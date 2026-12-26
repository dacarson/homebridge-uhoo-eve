'use strict';
// Turns uHoo's numbers into HomeKit's units.

const FIELDS = ['temp', 'humidity', 'pressure', 'voc', 'co2', 'co', 'ozone', 'no2', 'dust'];

// uHoo reports these gases in ppb; HomeKit wants µg/m³. Eve divides VOC by the
// same 4.57, so it shows the number the uHoo app shows.
const UG_PER_PPB = { voc: 4.57, ozone: 1.96, no2: 1.88 };

// uHoo's default limits, for a device that does not send its own
const LIMITS = {
  dust: { aMin: 0, min: 50, max: 100 },
  voc: { aMin: 0, min: 150, max: 250 },
  co2: { aMin: 400, min: 800, max: 1500 },
  co: { aMin: 0, min: 35, max: 70 },
  ozone: { aMin: 10, min: 30, max: 70 },
  no2: { aMin: 0, min: 100, max: 250 },
};

/** Does this account show temperatures in °F? */
function usesFahrenheit(device, userSettings) {
  const top = device.threshold && device.threshold.temp && device.threshold.temp.aMax;
  if (Number.isFinite(top)) {
    return top > 60; // 40 in °C, 104 in °F
  }
  return String((userSettings && userSettings.temp) || '').toLowerCase().startsWith('f');
}

/** Keep the numbers of a row and convert the temperature to °C. */
function clean(row, fahrenheit) {
  const out = {};
  for (const field of FIELDS) {
    const raw = row[field];
    const value = raw !== null && typeof raw === 'object' ? raw.value : raw;
    if (Number.isFinite(value)) {
      out[field] = field === 'temp' && fahrenheit ? (value - 32) / 1.8 : value;
    }
  }
  return out;
}

/**
 * 1 (excellent) to 5 (poor), as HomeKit counts, from the worst of the given
 * sensors. 0 is unknown. Green in the uHoo app is 1-2, yellow 3-4 and red 5.
 */
function airQuality(reading, threshold, fields = Object.keys(LIMITS)) {
  let worst = 0;
  for (const field of fields) {
    const value = reading[field];
    if (value === undefined) {
      continue;
    }
    const own = threshold && threshold[field];
    const ok = own && [own.aMin, own.min, own.max].every(Number.isFinite) && own.aMin < own.min && own.min < own.max;
    const { aMin, min, max } = ok ? own : LIMITS[field];
    let level = 5;
    if (value <= (aMin + min) / 2) level = 1;
    else if (value <= min) level = 2;
    else if (value <= (min + max) / 2) level = 3;
    else if (value <= max) level = 4;
    worst = Math.max(worst, level);
  }
  return worst;
}

const toDensity = (field, ppb) => ppb * UG_PER_PPB[field];

module.exports = { FIELDS, LIMITS, airQuality, clean, toDensity, usesFahrenheit };
