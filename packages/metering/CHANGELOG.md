# @carl/metering

## 0.2.0

### Minor Changes

- 85c9d70: Split the hosted org balance into included credits (granted each paid cycle, wiped at cycle end) and purchased credits (top-ups, never expire). Reservations spend included credits first. New ledger kinds grant and expire.
- 0241825: Hosted Claude runs on Amazon Bedrock global inference profiles and Gemini on the Gemini API, both priced at list price. Hosted Carl no longer routes through OpenRouter.
- 14df07d: Link GitHub App installations to hosted organizations and open pull requests automatically for Slack coding tasks. Carl posts the PR link and test result in the thread.
- 8937589: Own-key flow, round 2: the web dashboard reads as own-key mode (no included-credits wording, keys and model pointed to App Home, top-ups folded away), a key saved on Carl's AI asks whether to switch to it and is listed as not in use until then, members get a short note on which AI is on and that an admin can change it, hosted Home never mentions the deployment's configuration, a workspace on its own key starts on the provider's everyday model instead of the priciest one, and own-key receipts show input and output tokens.
- 8616e40: After each hosted task Carl sends the requester a private receipt (model, server time, Carl's 20%, total), and App Home lists recent receipts.

### Patch Changes

- c481333: Billing fixes from the independent review: a task is charged by the mode (own key or credits) it started in, plan refunds and disputes take the cycle's credits back and end the plan, a second paid subscription is cancelled and refunded, the cycle's credits are granted once when switching back to credits, refused subscriptions never grant, free server time needs a paid plan, and receipts say when a charge is still settling.
- 14df07d: Cache the stable request prefix on Anthropic models, directly and through OpenRouter, and price Anthropic models routed through OpenRouter.
- Updated dependencies [01a9ab1]
- Updated dependencies [985e173]
- Updated dependencies [03a2b32]
- Updated dependencies [70d9fa1]
- Updated dependencies [c481333]
- Updated dependencies [cc5ccb8]
- Updated dependencies [14df07d]
- Updated dependencies [235eed0]
- Updated dependencies [6323978]
- Updated dependencies [9cb1861]
- Updated dependencies [fd97285]
- Updated dependencies [85c9d70]
- Updated dependencies [baac2b3]
- Updated dependencies [c322b66]
- Updated dependencies [de6a484]
- Updated dependencies [0241825]
- Updated dependencies [14df07d]
- Updated dependencies [2b1d7d8]
- Updated dependencies [e9dca8e]
- Updated dependencies [0d124d8]
- Updated dependencies [353a6ed]
- Updated dependencies [ac0c607]
- Updated dependencies [277428f]
- Updated dependencies [8937589]
- Updated dependencies [94f6d4c]
- Updated dependencies [78cf449]
- Updated dependencies [4421b72]
- Updated dependencies [6461286]
- Updated dependencies [14df07d]
- Updated dependencies [14df07d]
- Updated dependencies [2cadb22]
- Updated dependencies [14df07d]
- Updated dependencies [b2bb6f9]
- Updated dependencies [13ec29e]
- Updated dependencies [8616e40]
- Updated dependencies [14df07d]
- Updated dependencies [7ceef40]
- Updated dependencies [f755368]
  - @carl/core@0.2.0
