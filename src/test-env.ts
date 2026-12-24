// Preloaded by `bun test` (see bunfig.toml). Runs before any module is imported,
// which matters because config.ts reads process.env once at load.
//
// The suite must not see the host's configuration, so every inherited RW_*
// variable is dropped first, whether it came from the shell or from a .env that
// Bun loaded. Deleting by prefix covers knobs that don't exist yet.
//
// What is then assigned are the settings whose default won't do:
//
// RW_ADMIN_EMAILS defaults to empty so an unconfigured deployment has no admin,
// and the web tests need an identity that actually clears the gate.
//
// The credential files default to paths under the home directory, so on a machine
// that runs the service the "no key" and "no token" tests would find real ones.
// /dev/null is not a directory, so nothing can exist beneath it.
for (const name of Object.keys(process.env)) {
  if (name.startsWith("RW_")) delete process.env[name];
}
process.env.RW_ADMIN_EMAILS = "admin@example.com";
process.env.RW_HUBBUB_KEY_FILE = "/dev/null/hubbub-key";
process.env.RW_GITHUB_TOKEN_FILE = "/dev/null/github-token";
