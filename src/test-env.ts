// Preloaded by `bun test` (see bunfig.toml). Runs before any module is imported,
// which matters because config.ts reads process.env once at load.
//
// Two kinds of setting belong here. The first is one whose *default* is
// deliberately unusable in production: RW_ADMIN_EMAILS is the case that forced
// this file to exist, since it defaults to empty so an unconfigured deployment
// has no admin, and the web tests need an identity that actually clears the gate.
// The second is one that would otherwise let the host into the suite. The
// credential files default to paths under the home directory, so on a machine
// that runs the service the "no key" and "no token" tests find real ones, and
// pass only on CI. /dev/null is not a directory, so nothing can exist beneath it.
//
// All are assigned outright rather than with ??=, because a value inherited from
// the shell is host state too.
process.env.RW_ADMIN_EMAILS = "admin@example.com";
process.env.RW_HUBBUB_KEY_FILE = "/dev/null/hubbub-key";
process.env.RW_GITHUB_TOKEN_FILE = "/dev/null/github-token";
