const { build } = require("./package.json");

// Local builds of the `personal` branch. Without a publish target the app ships no update feed,
// so it never offers the official release over this one. macOS needs at least an ad-hoc signature.
module.exports = {
  ...build,
  publish: null,
  mac: { ...build.mac, identity: "-", notarize: false, hardenedRuntime: false },
};
