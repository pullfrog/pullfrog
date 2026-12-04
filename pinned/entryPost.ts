#!/usr/bin/env node
//
// the root `post:` step, frozen the same way as ./entry.ts.

process.env.PULLFROG_EXACT_VERSION = "1";
await import("../entryPost.ts");
