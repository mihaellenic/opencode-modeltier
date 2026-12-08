# Changelog

## [1.1.0](https://github.com/mihaellenic/opencode-modeltier/compare/v1.0.0...v1.1.0) (2026-12-08)


### Features

* support #&lt;effort&gt; in tier entries and stop switching models mid-session ([ec5a4eb](https://github.com/mihaellenic/opencode-modeltier/commit/ec5a4eb641b6e86001ef8149bcf547f69ae0b590))
* support #&lt;effort&gt; in tier entries and stop switching models mid-session ([bbc0574](https://github.com/mihaellenic/opencode-modeltier/commit/bbc05742a8a7aec2fbb7f33b199b12af4573cce8))


### Bug Fixes

* route agents that set model to modeltier/&lt;tier&gt; ([b3027c3](https://github.com/mihaellenic/opencode-modeltier/commit/b3027c3da5dd7ed516c16e042d290daa16ee72b5))
* route agents that set model to modeltier/&lt;tier&gt; ([5a73c6c](https://github.com/mihaellenic/opencode-modeltier/commit/5a73c6c1f7c26cc7efefa6e39c4cef84458470a1))

## 1.0.0 (2026-12-08)


### ⚠ BREAKING CHANGES

* sessions persisted with `<provider>/tier-*` markers are no longer recognised; start a new session. Users with a deny-by-default `provider.use` policy must allow `modeltier`. A foreign `modeltier` provider disables markers (marker_provider_collision). Log events marker_collision and marker_provider_inactive are removed.

### Features

* add ModelTier configuration, stats, and routing guidance ([c5ccba7](https://github.com/mihaellenic/opencode-modeltier/commit/c5ccba75682b0bdf347498bbdb42271201860cae))
* classify qualifying fallback failures ([5fae96a](https://github.com/mihaellenic/opencode-modeltier/commit/5fae96ace8f629c1d111ff9d318a0fe06107a49e))
* delegation benchmark with per-model cost reporting ([420e0ac](https://github.com/mihaellenic/opencode-modeltier/commit/420e0ac846a3a8e0aaaef579bf72195dbfee3dc4))
* discover agent declarations ([0209ba6](https://github.com/mihaellenic/opencode-modeltier/commit/0209ba63ccde55df0d8ebe3abcc6895a0805bf73))
* fallback on qualifying retry errors ([913f997](https://github.com/mihaellenic/opencode-modeltier/commit/913f99746ce1ca9ec3c1b6510906476cdbc4f0a0))
* log tier selection events ([08bbe34](https://github.com/mihaellenic/opencode-modeltier/commit/08bbe34d57291fdeaaf6b708dd62059389854c18))
* marker refs and selection policy ([5a49d5d](https://github.com/mihaellenic/opencode-modeltier/commit/5a49d5dfbf808ff7901db6af26ce62dcc91e76de))
* overlay tier markers on agents ([452e678](https://github.com/mihaellenic/opencode-modeltier/commit/452e6785e28d7a0012dcb4a9d5143f1f6c37c9b4))
* persist session model bindings ([f316490](https://github.com/mihaellenic/opencode-modeltier/commit/f31649082f0181154b5a0f4cf392dd7e7284e4ad))
* register tiers as models of a plugin-owned ModelTier provider ([c64ed41](https://github.com/mihaellenic/opencode-modeltier/commit/c64ed4164aa2998358d88ee2b4c057c11d73132e))
* reserve models for subagent sessions ([eb8cf0f](https://github.com/mihaellenic/opencode-modeltier/commit/eb8cf0fc90cf9b36de60ae1266af102baf841ad7))
* resolve and protect prompt bindings ([5239f94](https://github.com/mihaellenic/opencode-modeltier/commit/5239f945b1cbcb2f209bf52d1f096df1098d3a39))
* show ModelTier routing totals in the session sidebar ([2adfa62](https://github.com/mihaellenic/opencode-modeltier/commit/2adfa629740cd9b51b87bfe5e24b4e0fadfa1893))
* tier files, layering and log file ([e72b9ec](https://github.com/mihaellenic/opencode-modeltier/commit/e72b9ecc1b2d8e0d206ff23a656994c5193ed942))
* wire plugin server hooks ([abd7a48](https://github.com/mihaellenic/opencode-modeltier/commit/abd7a48e11f07bd229d7e8f2677ee624b0baf547))


### Bug Fixes

* read the model catalog on registration instead of polling for the marker callback ([92e8085](https://github.com/mihaellenic/opencode-modeltier/commit/92e80855be8a4cb95c277a63d7a5be1918632cbd))
* wait for first marker callback before reporting registration ([b6fa56e](https://github.com/mihaellenic/opencode-modeltier/commit/b6fa56e7d69e9dfb9821bf2b2ca76eac10efd29b))

## Changelog
