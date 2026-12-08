# Third-party notices

The GraphQL integration in `instadmsweep.user.js` is adapted from
[unInsta by dustfeather and its contributors](https://github.com/dustfeather/uninsta),
revision `6070054d8c4fec11fdd263174b4d53efafb72e64`.

Source files studied and adapted: `src/api.ts`, `src/auth.ts`,
`src/interceptor.ts`, and `src/engine.ts`.

The upstream project is distributed under GPL-3.0. This project is distributed
under GPL-3.0-only; the license text is included in `LICENSE`.
Local changes include a separate analysis phase, confirmation, verified thread
identifier matching, GraphQL response validation, and sequential unsending with
diagnostics. No final conversation reread is performed.
