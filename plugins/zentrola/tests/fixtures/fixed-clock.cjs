'use strict'

// Preloaded into the MCP server under test so that date defaults do not depend on the real clock.
const fixedNow = Date.parse(process.env.ZENTROLA_TEST_NOW)
if (!Number.isFinite(fixedNow)) throw new Error('ZENTROLA_TEST_NOW must be a valid timestamp.')

globalThis.Date = class extends Date {
  constructor(...args) {
    super(...(args.length > 0 ? args : [fixedNow]))
  }

  static now() {
    return fixedNow
  }
}
