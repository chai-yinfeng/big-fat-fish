# big-fat-fish — development agreement

Companion for the user's family and friends (about 20 people at most). Start with
README.md, then load only the relevant section of ARCHITECTURE.md or
docs/DEV_WORKFLOW.md. If a local notes/HANDOVER.md (ignored by Git) exists, read it before starting: it holds the
current state, open items and the owner's decisions.

## Hard boundaries
- Authority alone owns persona, world and canonical memory. Console and QQ are
  adapters. The default conversation executor is companion-conversation, built on
  pi-agent-core behind the capabilities/conversation executor port; do not
  hand-write an agent loop. Channels are the chat entry points.
- Keep operator APIs/tokens, production state, reference recordings, model weights
  and platform credentials out of the model worker and Git. Never read old local
  credentials to populate a new environment. The configured origin is public.
- A generated/queued attachment is not delivery; require the platform receipt.
  If delivery status is unknown, do not blindly resend.
- Platform-given text, and screen OCR read at high confidence, count as the person's
  own words. Other machine output (transcripts, captions, low-confidence OCR) is
  derived content: label it as such and never present it as the person's own words.
  One class of it may be a source of long-term memory: WeChat's own transcript of a voice the person sent in their
  private chat (`transcript: true` on the observation). It and every memory resting on it stay marked as a voice
  transcript that may be misheard, never as verbatim words. Nothing else derived is memory evidence; a card or file the person sent in their private
  chat may only be the message a timed intent is set, moved or settled for (no quote, no fact, forgotten with it).
- NapCat upstream is gone; never rebuild, re-pull or prune the NapCat container or
  image on home-agent; keep the frozen 4.18.42 image until it fails.

## Permissions
- Ask before: bootstrapping/resetting a production data root, resuming a world,
  installing models, spending provider budget, or any data migration.
- Test messages/voice to the user's own bound QQ: one approval from the user covers
  the rest of that session. Sending to anyone else or to a group needs its own approval.
- Production diagnostic exports (docs/OPERATIONS.md "生产问题的按次导出"): read /srv/companion-diag only after the
  user says an export for a named problem is ready, and only that export. Do not ask for more than the window and
  conversation it covers. Never copy exported chat content into notes/, commit messages, CHANGELOG or any
  Git-tracked file, never send it to an external service, and keep no copy on the Mac once the diagnosis is done.

## Release to production (details: docs/RELEASE.md "发布与回退")
- Develop only on the Mac; the production host (SSH alias home-agent, x86_64;
  override with COMPANION_HOST) is production only. Never patch it.
- home-agent (mainland China) reaches GitHub/PyPI/Docker Hub poorly; its proxy
  http://127.0.0.1:7890 is the first fix (git repo-local http.https://github.com/.proxy,
  HTTPS_PROXY/-x, Docker daemon proxy), plus https://hf-mirror.com and the tuna PyPI
  mirror. Remind the user to use it when handing them networked commands there.
  The proxy tooling is maintained in this repo (status/update/diagnose commands and rollback;
  node domains rely on the subscription's own DNS rules): [deploy/home-agent-proxy/README.md](deploy/home-agent-proxy/README.md).
- The agent never runs sudo or companion-deploy and never asks for or handles the
  sudo password.
- Before any deploy hand-off, run staging on home-agent-dev (node deploy/staging/run.mjs,
  agent account, never prod) from the prod release to the new one; it must print
  STAGING PASSED. companion-deploy also refuses a release whose preflight fails.
- Agent part: tests pass → user approves the push to main → node --run stage:release
  → give the user the exact commands plus expected values: commit sha + subject,
  tarball sha256, and, when companion-deploy changed, its expected sha256 from
  git show <sha>:deploy/authority/companion-deploy/companion-deploy | shasum -a 256.
- The user runs the commands, compares the hashes and answers y.
- Then verify without sudo: cat /var/log/companion-deploy.status.json,
  tail /var/log/companion-deploy.log, journalctl _UID=$(id -u companion), and ss -ltn for
  ports 3001/3082/6099.
- A failed health check auto-restores the previous release: diagnose from the logs,
  fix on the Mac, release again.
- Use a separate checkout/data root for development; never let two QQ bridges
  answer the same real conversation.

## Git
- Begin with git status and the current commit. Make a focused local commit after
  relevant checks. One agent writes a working tree at a time; commit before handing off
  and never overwrite another tree's uncommitted edits.
- Push only where the user has authorized. Never force-push, rewrite published
  history, hard-reset, or delete data without explicit confirmation; prefer git revert.
- Enable the pre-commit check with git config --local core.hooksPath .githooks and
  do not bypass it.
- notes/ and ignored material stay local, never in public history.

## Verification and records
- Run the affected module first: node --run test:qq, test:speech, test:media,
  test:memory, test:authority, test:conversation, test:console, test:model, test:git,
  test:wechat, test:room or test:deploy. Full node --run test is for release,
  migration or cross-cutting changes.
- Batch remote commands and return bounded summaries, not whole logs.
- Report what really ran and what remains unverified; claim nothing without evidence.
- Each version gets short entries in CHANGELOG.md. No long per-round acceptance notes.
- Abandoning a route: delete its code, tests and docs in the same change.
- At the end of each stage check the docs against the code and update or remove what is out of date. A capability that
  needs a separately released part (e.g. the WeChat driver image) is written as live only once that part is live too.
- A switch or old path kept for rollback names its removal version; act before the next release.
