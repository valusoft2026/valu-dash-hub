# Contributing to Valu Dash Hub

Thanks for helping. A few things keep the project easy to work on:

1. **Open an issue first** for anything bigger than a small fix, so we can agree on the approach before you spend time on it.
2. **Keep pull requests small** — one fix or feature each, with a short description of what changed and how you tested it.
3. **Test on a real hub** where you can (`npm install && node server/server.js` runs it locally with its own data folder).
   Say plainly what you tested and what you couldn't.
4. **The web app is one file** (`public/index.html`, plain ES5 — no build step). Keep it that way: no frameworks, no
   bundler. Styles go in its `<style>` blocks, behaviour in its `<script>` blocks.
5. **Never commit secrets** — tokens, passwords, keys, `.env`, or anything from your `data/` folder.

## Contributor License Agreement

Before your first pull request can be merged you'll be asked to sign the project's
[Contributor License Agreement](CLA.md). A bot comments on your pull request; you sign by replying with this exact line:

> I have read the CLA Document and I hereby sign the CLA

It takes a minute and covers all your future contributions. The **CLA** check on the pull request turns green once everyone
with commits in it has signed (comment `recheck` if it doesn't). Commits must use an email address that belongs to your
GitHub account, or the bot can't tell they're yours. Signatures are public, on the `cla-signatures` branch. The agreement
lets the project keep one clear owner, so the hub can stay free while the native apps that use it are sold separately.

## Licence

By contributing you agree that your contributions are released under the project's licence (GNU AGPL-3.0) and the
Contributor License Agreement.
