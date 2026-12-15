---
name: paired-cases
description: Design a regression that distinguishes a requirement from a plausible but wrong implementation.
---
Before editing, find a shortcut that would pass an obvious example. Create two small tests using the public API. Hold the deciding condition fixed and reverse a distracting input that happened to agree with it. Then change only the deciding condition. Derive the expected results from the requirement. Check that the tests can reject the shortcut. Preserve existing checks and inspect any failure before changing an assertion.
