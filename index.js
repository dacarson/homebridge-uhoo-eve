'use strict';
const crypto = require('crypto');
const path = require('path');
const { version } = require('./package.json');
const { EveHistory, HistoryStore, STEP, average, eveUuid } = require('./lib/history');
const { LIMITS, airQuality, clean, toDensity, usesFahrenheit } = require('./lib/readings');
const { Uhoo } = require('./lib/uhoo');

const PLUGIN = 'homebridge-uhoo-eve';
const PLATFORM = 'UhooEve';
const STALE = 30 * 60; // seconds without a new reading before HomeKit shows "No Response"
const WINDOW = 3 * 3600; // seconds of minute data per request, as the phone app does
const MAX_DAYS = 27; // of history: just under the 4 weeks that fit
const HISTORY_RETRY = 5 * 60 * 1000;

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const now = () => Math.floor(Date.now() / 1000);
const number = (value, fallback, min, max) => (
  Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback);

/** One uHoo device: one or two HomeKit accessories sharing a history. */
class Sensor {
  constructor(platform, device) {
    this.platform = platform;
    this.log = platform.log;
    this.serial = String(device.serialNumber);
    this.name = String(device.name || 'uHoo').replace(/[^\p{L}\p{N} ']/gu, ' ').replace(/\s+/g, ' ').trim() || 'uHoo';
    this.reading = {};
    this.time = 0; // of the last reading
    this.updates = []; // functions that push the current values to HomeKit
    this.offline = false;

    const id = crypto.createHash('sha256').update(this.serial).digest('hex').slice(0, 12);
    this.store = new HistoryStore(path.join(platform.storage, `uhoo-eve-history-${id}.json`), this.log);
    this.histories = [];
    this.syncing = false;
    this.syncAfter = 0;

    this.addMain();
    if (platform.co2Accessory) {
      this.addCo2();
    }
  }

  /** Everything the uHoo measures. In Eve this looks like an Eve Room with air pressure. */
  addMain() {
    const { Service, Characteristic: C } = this.platform.hap;
    const accessory = this.platform.accessory(this.serial, this.name, this.serial);

    const air = this.service(accessory, Service.AirQualitySensor, 'Air Quality');
    this.show(air, C.AirQuality, () => airQuality(this.reading, this.threshold));
    this.show(air, C.VOCDensity, () => this.density('voc'), { maxValue: 65535 });
    this.show(air, C.PM2_5Density, () => this.reading.dust);
    this.show(air, C.OzoneDensity, () => this.density('ozone'));
    this.show(air, C.NitrogenDioxideDensity, () => this.density('no2'));
    air.setPrimaryService(true);

    this.addClimate(accessory);

    const { AirPressureService, AirPressure } = this.platform.eve;
    const pressure = this.service(accessory, AirPressureService, 'Air Pressure');
    this.show(pressure, AirPressure, () => this.reading.pressure);

    const co2 = this.service(accessory, Service.CarbonDioxideSensor, 'Carbon Dioxide');
    this.show(co2, C.CarbonDioxideDetected, () => this.alarm('co2', this.platform.co2Alert));
    this.show(co2, C.CarbonDioxideLevel, () => this.reading.co2);

    const co = this.service(accessory, Service.CarbonMonoxideSensor, 'Carbon Monoxide');
    this.show(co, C.CarbonMonoxideDetected, () => this.alarm('co', LIMITS.co.min));
    this.show(co, C.CarbonMonoxideLevel, () => this.reading.co);

    this.addHistory(accessory, ['temp', 'humidity', 'pressure', 'voc']);
  }

  /** Looks like an original Eve Room, the only kind for which Eve graphs ppm. */
  addCo2() {
    const { Service, Characteristic: C } = this.platform.hap;
    const accessory = this.platform.accessory(`${this.serial}-CO2`, `${this.name} CO2`, `${this.serial}-CO2`);
    const { EveRoomLevel, EveRoomData } = this.platform.eve;

    const air = this.service(accessory, Service.AirQualitySensor, 'CO2');
    this.show(air, C.AirQuality, () => airQuality(this.reading, this.threshold, ['co2']));
    this.show(air, C.CarbonDioxideLevel, () => this.reading.co2);
    this.show(air, EveRoomLevel, () => this.reading.co2);
    this.characteristic(air, EveRoomData);
    air.setPrimaryService(true);

    this.addClimate(accessory);
    this.addHistory(accessory, ['temp', 'humidity', 'co2', 'room']);
  }

  addClimate(accessory) {
    const { Service, Characteristic: C } = this.platform.hap;
    const temp = this.service(accessory, Service.TemperatureSensor, 'Temperature');
    this.show(temp, C.CurrentTemperature, () => this.reading.temp, { minValue: -40 });
    // Eve shows no air quality graph without this
    this.characteristic(temp, C.TemperatureDisplayUnits)
      .onGet(() => this.displayUnits || 0)
      .onSet((value) => { this.displayUnits = value; });
    const humidity = this.service(accessory, Service.HumiditySensor, 'Humidity');
    this.show(humidity, C.CurrentRelativeHumidity, () => this.reading.humidity);
  }

  addHistory(accessory, series) {
    this.histories.push(new EveHistory(this.platform.hap, accessory, this.store, series));
  }

  density(field) {
    const ppb = this.reading[field];
    return ppb === undefined ? undefined : Math.round(toDensity(field, ppb));
  }

  alarm(field, level) {
    const value = this.reading[field];
    return value === undefined ? undefined : Number(value >= level);
  }

  service(accessory, Type, name) {
    return accessory.getService(Type) || accessory.addService(Type, name);
  }

  characteristic(service, Type) {
    return service.testCharacteristic(Type) ? service.getCharacteristic(Type) : service.addCharacteristic(Type);
  }

  /** Connect a characteristic to a function that returns its current value. */
  show(service, Type, value, props) {
    const { HapStatusError, HAPStatus } = this.platform.hap;
    const characteristic = this.characteristic(service, Type);
    if (props) {
      characteristic.setProps(props);
    }
    const current = () => {
      const v = this.fresh() ? value() : undefined;
      if (v === undefined) {
        throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
      }
      const { minValue = -Infinity, maxValue = Infinity } = characteristic.props;
      return Math.min(maxValue, Math.max(minValue, v));
    };
    characteristic.onGet(current);
    this.updates.push(() => {
      let v;
      try {
        v = current();
      } catch (err) {
        v = err;
      }
      characteristic.updateValue(v);
    });
  }

  fresh() { return this.time > now() - STALE; }

  update(device, userSettings) {
    this.fahrenheit = usesFahrenheit(device, userSettings);
    this.threshold = device.threshold;
    if (device.data && Number.isFinite(device.data.timestamp)) {
      this.reading = clean(device.data, this.fahrenheit);
      this.time = device.data.timestamp;
      this.log.debug(`${this.name}: ${JSON.stringify(this.reading)}`);
    }
    this.refresh();
    this.syncHistory().catch((err) => {
      this.syncAfter = Date.now() + HISTORY_RETRY;
      this.log.warn(`${this.name}: could not load history, will try again: ${err.message}`);
    });
  }

  /** Push the current values, or an error once the last reading is too old. */
  refresh() {
    const offline = !this.fresh();
    if (offline !== this.offline) {
      this.offline = offline;
      this.log[offline ? 'warn' : 'info'](`${this.name}: ${offline ? 'no recent readings from uHoo' : 'readings are back'}`);
    }
    this.updates.forEach((push) => push());
  }

  /**
   * Fetch the minute data of every finished 10 minutes that is not stored yet.
   * This also loads the past on first run and fills in after Homebridge was off.
   */
  async syncHistory() {
    const end = Math.floor(this.time / STEP) * STEP;
    if (this.syncing || !this.time || Date.now() < this.syncAfter) {
      return;
    }
    // The setting is for the first run. Later, any gap is filled as far as Eve's 4 weeks go.
    const first = this.store.syncedTo === null;
    const oldest = Math.floor(now() / STEP) * STEP - (first ? this.platform.historyDays : MAX_DAYS) * 86400;
    let from = first ? oldest : Math.max(this.store.syncedTo, oldest);
    if (from >= end) {
      return;
    }
    this.syncing = true;
    try {
      const long = end - from > WINDOW;
      if (long) {
        this.log.info(`${this.name}: loading history since ${new Date(from * 1000).toLocaleString()}`);
      }
      while (from < end) {
        const to = Math.min(from + WINDOW, end);
        const rows = await this.platform.uhoo.minutes(this.serial, from, to);
        const cleaned = rows.map((r) => ({ timestamp: r.timestamp, ...clean(r, this.fahrenheit) }));
        this.store.add(average(cleaned), to);
        from = to;
        if (from < end) {
          await sleep(1000);
        }
      }
      if (long) {
        this.log.info(`${this.name}: history loaded, ${this.store.entries.length} entries stored`);
      }
    } finally {
      this.syncing = false;
      this.histories.forEach((h) => h.changed());
    }
  }
}

class UhooPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.api = api;
    this.hap = api.hap;
    this.cached = new Map(); // accessories that Homebridge remembers
    this.used = new Set();
    this.added = []; // new accessories, not registered yet
    this.sensors = new Map();
    this.failing = false;
    config = config || {};
    if (!config.username || !config.password) {
      log.warn('Enter your uHoo email and password in the plugin settings');
      return;
    }
    this.co2Accessory = config.co2Accessory !== false;
    this.co2Alert = number(config.co2Alert, 1500, 500, 10000);
    this.historyDays = number(config.historyDays, 14, 0, MAX_DAYS);
    this.pollMs = number(config.pollSeconds, 60, 60, 3600) * 1000;
    this.storage = api.user.storagePath();
    this.eve = this.eveTypes();
    this.uhoo = new Uhoo({
      username: String(config.username).trim(),
      password: String(config.password),
      file: path.join(this.storage, 'uhoo-eve-login.json'),
      log,
    });
    api.on('didFinishLaunching', () => this.poll());
    api.on('shutdown', () => clearTimeout(this.timer));
  }

  /** Characteristics that only Eve knows. */
  eveTypes() {
    const { Characteristic, Service, Formats, Perms } = this.hap;
    const define = (name, id, props) => class extends Characteristic {
      static UUID = eveUuid(id);
      constructor() {
        super(name, eveUuid(id), { perms: [Perms.PAIRED_READ, Perms.NOTIFY], ...props });
        this.value = this.getDefaultValue();
      }
    };
    const AirPressure = define('Air Pressure', '10F', {
      format: Formats.FLOAT, unit: 'hPa', minValue: 700, maxValue: 1100, minStep: 0.1,
    });
    return {
      AirPressure,
      EveRoomLevel: define('Eve Air Quality', '10B', {
        format: Formats.UINT16, unit: 'ppm', minValue: 0, maxValue: 5000, minStep: 1,
      }),
      EveRoomData: define('Eve Air Quality Data', '132', {
        format: Formats.DATA, perms: [Perms.PAIRED_READ, Perms.HIDDEN],
      }),
      AirPressureService: class extends Service {
        static UUID = eveUuid('00A');
        constructor(name, subtype) {
          super(name, eveUuid('00A'), subtype);
          this.addCharacteristic(AirPressure);
        }
      },
    };
  }

  configureAccessory(accessory) { this.cached.set(accessory.UUID, accessory); }

  /** Find or create an accessory. */
  accessory(id, name, serial) {
    const uuid = this.hap.uuid.generate(`${PLUGIN}:${id}`);
    let accessory = this.cached.get(uuid);
    if (!accessory) {
      accessory = new this.api.platformAccessory(name, uuid, this.hap.Categories.SENSOR);
      this.cached.set(uuid, accessory);
      this.added.push(accessory);
      this.log.info(`Added ${name}`);
    }
    this.used.add(uuid);
    const { Service, Characteristic: C } = this.hap;
    // Eve joins the graphs of accessories that share a serial number, and "/" breaks them
    accessory.getService(Service.AccessoryInformation)
      .setCharacteristic(C.Manufacturer, 'uHoo')
      .setCharacteristic(C.Model, 'uHoo Air Quality Sensor')
      .setCharacteristic(C.SerialNumber, serial.replace(/\//g, '-'))
      .setCharacteristic(C.FirmwareRevision, version);
    return accessory;
  }

  async poll() {
    try {
      const { devices, userSettings } = await this.uhoo.latest();
      if (this.failing) {
        this.log.info('uHoo is answering again');
        this.failing = false;
      }
      this.show(devices, userSettings);
    } catch (err) {
      // Once per problem, not once a minute
      this.log[this.failing ? 'debug' : 'warn'](`Could not read from uHoo: ${err.message || err.code}`);
      this.failing = true;
      this.sensors.forEach((sensor) => sensor.refresh());
    }
    this.timer = setTimeout(() => this.poll(), this.pollMs);
  }

  show(devices, userSettings) {
    for (const device of devices) {
      if (!device || !device.serialNumber) {
        continue;
      }
      if (!this.sensors.has(device.serialNumber)) {
        this.sensors.set(device.serialNumber, new Sensor(this, device));
        this.api.registerPlatformAccessories(PLUGIN, PLATFORM, this.added);
        this.api.updatePlatformAccessories([...this.cached.values()].filter((a) => this.used.has(a.UUID)));
        this.added = [];
      }
      this.sensors.get(device.serialNumber).update(device, userSettings);
    }
    if (this.sensors.size) { // never on an empty reply: removing loses rooms and automations
      const old = [...this.cached.values()].filter((a) => !this.used.has(a.UUID));
      if (old.length) {
        this.api.unregisterPlatformAccessories(PLUGIN, PLATFORM, old);
        old.forEach((a) => {
          this.cached.delete(a.UUID);
          this.log.info(`Removed ${a.displayName}`);
        });
      }
    } else {
      this.log.warn('This uHoo account has no devices');
    }
  }
}

module.exports = (api) => api.registerPlatform(PLUGIN, PLATFORM, UhooPlatform);
