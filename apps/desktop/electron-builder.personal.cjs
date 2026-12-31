const { readFileSync } = require("node:fs");
const { homedir } = require("node:os");
const { join } = require("node:path");
const { build } = require("./package.json");

const identityFile = join(homedir(), ".config", "rakazo", "mac-signing-identity");
const identity = readFileSync(identityFile, "utf8").trim();
if (!/^[A-F0-9]{40}$/.test(identity)) {
  throw new Error(`Expected a code signing certificate fingerprint in ${identityFile}`);
}

module.exports = {
  ...build,
  publish: null,
  forceCodeSigning: true,
  mac: { ...build.mac, identity, timestamp: "none", notarize: false, hardenedRuntime: false },
};
