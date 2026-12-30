'use strict';
// Stores 10-minute averages and serves them to the Eve app.
//
// The protocol was worked out by the authors of fakegato-history
// (https://github.com/simont77/fakegato-history) and homebridge-lib
// (https://github.com/ebaauw/homebridge-lib).
const { readJson, writeJson } = require('./files');
const { FIELDS, toDensity } = require('./readings');

const STEP = 600; // seconds per entry: Eve expects one every 10 minutes
const SIZE = 4032; // entries: 4 weeks
const EVE_EPOCH = 978307200; // 2001-01-01, where Eve's clock starts
const eveUuid = (id) => `E863F${id}-079E-48FF-8F27-9C2605A29F52`;

const u16 = (n) => Math.min(0xffff, Math.max(0, Math.round(n)));

// Eve's code for each kind of value, its length in bytes, and how to write it
const SERIES = {
  temp: { tag: 0x01, length: 2, write: (b, v, o) => b.writeInt16LE(Math.round(v * 100), o) },
  humidity: { tag: 0x02, length: 2, write: (b, v, o) => b.writeUInt16LE(u16(v * 100), o) },
  pressure: { tag: 0x03, length: 2, write: (b, v, o) => b.writeUInt16LE(u16(v * 10), o) },
  // Eve shows nothing for 0. The lowest that a real Eve Room sends is 5 µg/m³, about 1 ppb.
  voc: { tag: 0x22, length: 2, write: (b, v, o) => b.writeUInt16LE(u16(Math.max(5, toDensity('voc', v))), o) },
  // The rest of what a second-generation Eve Room sends, mostly about its battery.
  // Fixed values, as in fakegato-history: Eve may show no graph without them.
  room29: { tag: 0x29, length: 1, always: true, write: (b, v, o) => b.writeUInt8(0, o) },
  room25: { tag: 0x25, length: 1, always: true, write: (b, v, o) => b.writeUInt8(84, o) },
  room23: { tag: 0x23, length: 2, always: true, write: (b, v, o) => b.writeUInt16LE(4008, o) },
  room28: { tag: 0x28, length: 1, always: true, write: (b, v, o) => b.writeUInt8(1, o) },
};

// The sets of values that Eve is known to graph. It is strict: with air pressure
// added to the first, it shows no air quality.
const EVE_ROOM = ['temp', 'humidity', 'voc', 'room29', 'room25', 'room23', 'room28'];
const EVE_WEATHER = ['temp', 'humidity', 'pressure'];

/** Average minute readings into entries, each stamped with the end of its 10 minutes. */
function average(rows) {
  const buckets = new Map();
  for (const row of rows) {
    const time = (Math.floor(row.timestamp / STEP) + 1) * STEP;
    if (!buckets.has(time)) {
      buckets.set(time, []);
    }
    buckets.get(time).push(row);
  }
  const entries = [];
  for (const time of [...buckets.keys()].sort((a, b) => a - b)) {
    const entry = { time };
    for (const field of FIELDS) {
      const values = buckets.get(time).map((r) => r[field]).filter(Number.isFinite);
      if (values.length) {
        entry[field] = Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 100) / 100;
      }
    }
    if (Object.keys(entry).length > 1) {
      entries.push(entry);
    }
  }
  return entries;
}

/**
 * The entries of one uHoo, kept in a file. Eve remembers the number of the last
 * entry it read, so numbers only ever go up. The entry numbered `first` is not
 * a reading: it tells Eve the time that the others count from.
 */
class HistoryStore {
  constructor(file, log) {
    this.file = file;
    this.log = log;
    const saved = readJson(file);
    const ok = saved && Array.isArray(saved.entries) && saved.first >= 1 && Number.isFinite(saved.start);
    this.start = ok ? saved.start : null; // the time that entries count from
    this.first = ok ? saved.first : 1;
    this.entries = ok ? saved.entries : [];
    this.syncedTo = ok ? saved.syncedTo : null; // everything before this was fetched
  }

  get last() { return this.first + this.entries.length; }

  get(number) { return this.entries[number - this.first - 1]; }

  add(entries, syncedTo) {
    for (const entry of entries) {
      const previous = this.entries[this.entries.length - 1];
      if (previous && entry.time <= previous.time) {
        continue;
      }
      if (this.start === null) {
        this.start = entry.time;
      }
      this.entries.push(entry);
      if (this.entries.length >= SIZE) {
        this.entries.shift();
        this.first++;
      }
    }
    this.syncedTo = syncedTo;
    try {
      writeJson(this.file, {
        start: this.start, first: this.first, syncedTo: this.syncedTo, entries: this.entries,
      });
    } catch (err) {
      this.log.warn(`Could not save the history: ${err.message}`);
    }
  }
}

/** Eve's history service for one accessory, showing some of a store's values. */
class EveHistory {
  constructor(hap, accessory, store, series) {
    this.store = store;
    this.series = series.map((name) => ({ name, ...SERIES[name] }));
    this.next = null; // the entry to send when Eve asks for more

    const { Formats, Perms } = hap;
    const define = (name, id, perms) => class extends hap.Characteristic {
      static UUID = eveUuid(id);
      constructor() {
        super(name, eveUuid(id), { format: Formats.DATA, perms: [...perms, Perms.HIDDEN] });
      }
    };
    const read = [Perms.PAIRED_READ, Perms.NOTIFY];
    const Status = define('History Status', '116', read);
    const Entries = define('History Entries', '117', read);
    const Request = define('History Request', '11C', [Perms.PAIRED_WRITE]);
    const SetTime = define('Set Time', '121', [Perms.PAIRED_WRITE]);

    const uuid = eveUuid('007');
    this.service = accessory.services.find((s) => s.UUID === uuid)
      || accessory.addService(new hap.Service(`${accessory.displayName} History`, uuid));
    const use = (type) => (this.service.testCharacteristic(type)
      ? this.service.getCharacteristic(type) : this.service.addCharacteristic(type));

    this.status = use(Status).onGet(() => this.statusValue());
    use(Entries).onGet(() => this.entriesValue());
    use(Request).onSet((value) => this.request(value));
    use(SetTime).onSet(() => {});
    this.changed();
  }

  /** Tell Eve that there are new entries. */
  changed() { this.status.updateValue(this.statusValue()); }

  statusValue() {
    const { store } = this;
    if (store.start === null) {
      return '';
    }
    const latest = store.entries[store.entries.length - 1];
    const b = Buffer.alloc(13 + 2 * this.series.length + 14);
    let o = 0;
    o = b.writeUInt32LE(latest.time - store.start, o);
    o = b.writeUInt32LE(0, o);
    o = b.writeUInt32LE(store.start - EVE_EPOCH, o);
    o = b.writeUInt8(this.series.length, o);
    for (const { tag, length } of this.series) {
      o = b.writeUInt8(tag, o);
      o = b.writeUInt8(length, o);
    }
    o = b.writeUInt16LE(store.last - store.first + 1, o);
    o = b.writeUInt16LE(SIZE, o);
    o = b.writeUInt32LE(store.first, o);
    o = b.writeUInt32LE(0, o);
    b.writeUInt16LE(0x0101, o);
    return b.toString('base64');
  }

  /** Eve asks for everything from an entry number onwards. */
  request(value) {
    const b = Buffer.from(String(value), 'base64');
    if (b.length >= 6) {
      this.next = b.readUInt32LE(2);
    }
  }

  /** Up to 11 entries per read, then a single 0 when there are no more. */
  entriesValue() {
    const { store } = this;
    if (this.next === null || store.start === null || this.next > store.last) {
      this.next = null;
      return Buffer.from([0]).toString('base64');
    }
    this.next = Math.max(this.next, store.first);
    const parts = [];
    for (; parts.length < 11 && this.next <= store.last; this.next++) {
      parts.push(this.next === store.first ? this.clockEntry(this.next) : this.entry(this.next));
    }
    return Buffer.concat(parts).toString('base64');
  }

  clockEntry(number) {
    const b = Buffer.alloc(21);
    b.writeUInt8(21, 0);
    b.writeUInt32LE(number, 1);
    b.writeUInt8(1, 5);
    b.writeUInt8(0x81, 9);
    b.writeUInt32LE(this.store.start - EVE_EPOCH, 10);
    return b;
  }

  entry(number) {
    const values = this.store.get(number);
    const b = Buffer.alloc(32);
    b.writeUInt32LE(number, 1);
    b.writeUInt32LE(values.time - this.store.start, 5);
    let present = 0;
    let o = 10;
    this.series.forEach(({ name, length, write, always }, i) => {
      if (always || values[name] !== undefined) {
        present |= 1 << i;
        write(b, values[name], o);
        o += length;
      }
    });
    b.writeUInt8(present, 9);
    b.writeUInt8(o, 0);
    return b.subarray(0, o);
  }
}

module.exports = { EVE_ROOM, EVE_WEATHER, EveHistory, HistoryStore, SIZE, STEP, average, eveUuid };
