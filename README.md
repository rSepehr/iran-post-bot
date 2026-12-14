# Iran Post Telegram Tracker

A Telegram bot that checks Iran Post parcel status on [tracking.post.ir](https://tracking.post.ir), every hour or on demand.

- **Telegram bot**: Cloudflare Worker (`workers/cloudflare-telegram.js`)
- **Checker**: GitHub Actions + `tracker.py` (CAPTCHA solved locally with `ddddocr`)
- **Relay**: Arvan Edge inside Iran (`workers/arvan-post-relay.js`), which only forwards requests to tracking.post.ir

Full setup guide (in Persian): **[README_FA.md](README_FA.md)**

## Security

- No secrets in the repository. Use GitHub Secrets and Cloudflare Secrets.
- Keep the repository private: workflow logs of public repositories are visible to everyone.

## License

MIT. See [LICENSE](LICENSE).
