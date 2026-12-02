# STEADY swing bot

Separate from the JIMMY bot: its own code (`bot/steady.mjs`), rules (`bot/steady-config.json`), workflow (`.github/workflows/steady-bot.yml`), results (`steady.json` on the `steady-data` branch), page (`steady.html`) and wallet secret.

- Coin: STEADY, contract `AvvXpCVph4PtJ5urfhetPkdZYh8o4uW7CawUA2MK8hFT` only. A different coin also called STEADY (`2o1xCq4K…GaGZP`) is ignored.
- Rule: buy $20 when the price is 60% below its 24-hour high, sell at +50%, hard stop at -15%, wait an hour after any sell. One position at a time, never adds to it.
- **Hard cap: never more than $20 of real money in a trade, and it stops for good after losing $20.** This is in the code, not just the settings.

**History note (from the owner):** Dec 1 2026 looked like a rug pull: market cap fell from about $500K to about $50K by Dec 2. As of Dec 2 it looks like someone is trying to build it back up. High risk.

**Backtest (4.7 days, Nov 28 to Dec 2):** the 60%-dip rule made about +$31 on $20 trades over 9-10 trades, but it was the best of 72 rule sets on a tiny sample, so it's overfit. Fixed market-cap levels ($100K, $120K, $150K) lost money because each support level broke the next day.

**Live switch:** paper (fake money) unless the repo variable `STEADY_LIVE` is `on` AND the secret `STEADY_BOT_KEY` is set. The secret can be a private key or a long made-up passphrase (24+ characters); a passphrase is turned into the bot's own wallet (scrypt), so nobody has to export or see a key. The bot shows its wallet address on its page; send it SOL there. To stop live trading, delete `STEADY_LIVE`. To cash out, put your Phantom address in `withdrawTo` in `bot/steady-config.json`: the bot sells, sends all SOL there, and stops.
