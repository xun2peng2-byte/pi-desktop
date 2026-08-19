"use strict";

function decrypt(codec, value) {
  return value ? codec.decrypt(value) : "";
}

function legacyPassword(value) {
  return value ? Buffer.from(value, "base64").toString("utf8") : "";
}

function migrateSourceSecrets(source, codec) {
  const next = structuredClone(source);
  let changed = false;
  if (next.passwordEnc) {
    next.passwordSecret ||= codec.encrypt(legacyPassword(next.passwordEnc));
    delete next.passwordEnc;
    changed = true;
  }
  if (next.ssh && (next.ssh.password || next.ssh.passphrase)) {
    if (next.ssh.password) next.ssh.passwordSecret ||= codec.encrypt(next.ssh.password);
    if (next.ssh.passphrase) next.ssh.passphraseSecret ||= codec.encrypt(next.ssh.passphrase);
    delete next.ssh.password;
    delete next.ssh.passphrase;
    changed = true;
  }
  return { source: next, changed };
}

function migrateSources(sources, codec) {
  const migrated = {};
  let changed = false;
  for (const [id, source] of Object.entries(sources || {})) {
    const result = migrateSourceSecrets(source, codec);
    migrated[id] = result.source;
    changed ||= result.changed;
  }
  return { sources: migrated, changed };
}

function toClientSource(source) {
  const { password, passwordEnc, passwordSecret, ...safe } = source;
  const ssh = safe.ssh && { ...safe.ssh };
  if (ssh) {
    delete ssh.password;
    delete ssh.passphrase;
    delete ssh.passwordSecret;
    delete ssh.passphraseSecret;
    ssh.hasPassword = !!(source.ssh.passwordSecret || source.ssh.password);
    ssh.hasPassphrase = !!(source.ssh.passphraseSecret || source.ssh.passphrase);
  }
  return { ...safe, ...(ssh ? { ssh } : {}), hasPassword: !!(passwordSecret || passwordEnc || password) };
}

function effectiveSource(source, codec) {
  const config = { ...source, password: decrypt(codec, source.passwordSecret) };
  delete config.passwordSecret;
  delete config.passwordEnc;
  if (source.ssh && source.ssh.enabled) {
    config.ssh = {
      ...source.ssh,
      password: decrypt(codec, source.ssh.passwordSecret),
      passphrase: decrypt(codec, source.ssh.passphraseSecret),
    };
    delete config.ssh.passwordSecret;
    delete config.ssh.passphraseSecret;
  }
  return config;
}

function updateSecret(target, input, previous, field, codec) {
  if (!Object.hasOwn(input, field)) target[`${field}Secret`] = previous && previous[`${field}Secret`];
  else if (input[field]) target[`${field}Secret`] = codec.encrypt(String(input[field]));
  else delete target[`${field}Secret`];
  delete target[field];
}

function mergeSourceSecrets(record, input, previous, codec) {
  updateSecret(record, input, previous, "password", codec);
  delete record.hasPassword;
  if (!input.ssh && !record.ssh) return record;
  const previousSsh = previous && previous.ssh || {};
  const inputSsh = input.ssh || {};
  record.ssh = { ...previousSsh, ...(record.ssh || {}), ...inputSsh };
  updateSecret(record.ssh, inputSsh, previousSsh, "password", codec);
  updateSecret(record.ssh, inputSsh, previousSsh, "passphrase", codec);
  delete record.ssh.hasPassword;
  delete record.ssh.hasPassphrase;
  if (record.ssh.authType === "key") delete record.ssh.passwordSecret;
  else delete record.ssh.passphraseSecret;
  return record;
}

module.exports = { effectiveSource, mergeSourceSecrets, migrateSources, toClientSource };
