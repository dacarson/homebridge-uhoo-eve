# homebridge-uhoo-eve

Adds a uHoo air quality sensor to Apple HomeKit through Homebridge, with history graphs in the Eve app. It signs in to uHoo's server with your normal uHoo email and password.

The uHoo API used here was worked out by Christopher Sacca's Python project [pyuhoo](https://github.com/csacca/pyuhoo). See [Credits](#credits).

This is not made or supported by uHoo. It uses the private API of the uHoo phone app, so it may stop working whenever uHoo changes that.

## Install

The plugin is not on npm. Install it from GitHub:

- **Homebridge installed as a service on a Raspberry Pi** (the official image or `apt` package): open **Terminal** in the Homebridge web page and run

      npm install https://github.com/dacarson/homebridge-uhoo-eve/archive/refs/heads/main.tar.gz

- **Homebridge installed with `npm install -g`**:

      sudo npm install -g https://github.com/dacarson/homebridge-uhoo-eve/archive/refs/heads/main.tar.gz

Then open **Plugins** in the Homebridge web page, choose **uHoo with Eve history**, enter your email and password, save, and restart Homebridge.

Or edit `config.json`:

    "platforms": [
      { "platform": "UhooEve", "name": "uHoo", "username": "you@example.com", "password": "..." }
    ]

Homebridge keeps the password unencrypted in `config.json`, as it does for every plugin.

## What you get

| Reading | Current value | Graph in Eve |
| --- | --- | --- |
| Temperature, humidity | yes | yes |
| Air pressure | yes, on the second accessory | yes, on the second accessory |
| VOC | yes | yes, as Eve's Air Quality graph |
| CO2 | yes | no: Eve stopped graphing it for anything but its own old sensors |
| PM2.5, ozone, NO2, CO | yes | no: Eve has no known history type for them |

- **Two accessories.** Eve is strict about which combinations of readings it graphs. The main accessory sends the same history as a second-generation Eve Room, which has no air pressure, so that has its own accessory. It repeats temperature and humidity. You can turn it off in the settings.
- **VOC of 0** is drawn as about 1 ppb, because Eve shows nothing for 0.
- **Past readings.** The first run loads 14 days, which takes a few minutes. Later runs fill any gap left while Homebridge was off.
- **Apple's Home app** shows current values only, and does not show air pressure.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `username`, `password` | | as in the uHoo app |
| `pressureAccessory` | `true` | the second accessory, for air pressure |
| `co2Alert` | `1500` | ppm at which HomeKit reports high CO2 |
| `historyDays` | `14` | days loaded on first run, 0 to 27 |
| `pollSeconds` | `60` | time between updates |

Air quality is the worst of PM2.5, VOC, CO2, CO, ozone and NO2, judged by the limits set in your uHoo account: green is Excellent or Good, yellow is Fair or Inferior, red is Poor.

**Do not rely on this as a carbon monoxide alarm.** It depends on Wi-Fi, the internet and uHoo's server.

## If something is wrong

- *sign-in failed* in the log: check the email and password. After a failure it waits 15 minutes; restart Homebridge to try at once.
- *No Response* in HomeKit: uHoo has had no new reading for 30 minutes.
- To load the past again, stop Homebridge, delete `uhoo-eve-history-*.json` from its storage folder, remove the accessories from Homebridge's cache, and start it.

## Updating from 1.0

Version 1.1 replaces both accessories with new ones, so that Eve loads their history from the beginning. Put them in their rooms again, and add them again to any scenes or automations. The history itself is kept.

## Credits

- **uHoo API:** [pyuhoo](https://github.com/csacca/pyuhoo) by Christopher Sacca, the original Python project that reverse-engineered it. The sign-in steps, password encryption and endpoints in `lib/uhoo.js` are a JavaScript version of its code, with updates for the current uHoo app.
- **Eve history:** [fakegato-history](https://github.com/simont77/fakegato-history) by simont77 and contributors, and [homebridge-lib](https://github.com/ebaauw/homebridge-lib) by Erik Baauw, which worked out and documented the protocol that `lib/history.js` implements.

## License

[MIT](LICENSE). The license of pyuhoo is in [NOTICE](NOTICE).
