#!/usr/bin/env node
//
// `pullfrog/pullfrog/pinned`: the root action frozen on the release this commit ships, for a policy
// that approves one reviewed SHA for many repos and cannot require `PULLFROG_EXACT_VERSION` in each
// workflow (the ASF's). `action.yml` here is a copy of the root one. See wiki/action-bootstrap.md.

process.env.PULLFROG_EXACT_VERSION = "1";
// a static import would run the root entry before the flag is set
await import("../entry.ts");
