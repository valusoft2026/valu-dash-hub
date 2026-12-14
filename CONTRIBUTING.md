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

Every pull request has a checkbox for the project's [Contributor License Agreement](CLA.md):

> I have read CLA.md and agree to it for this and all my contributions to Valu Dash

Read the agreement and tick the box. **Pull requests without the box ticked aren't merged.** The agreement lets the project
keep one clear owner, so the hub can stay free while the native apps that use it are sold separately.

## Licence

By contributing you agree that your contributions are released under the project's licence (GNU AGPL-3.0) and the
Contributor License Agreement.
