# Practice Scalper (paper trading only)

A memecoin scalping bot that trades **fake money only**. It has no wallet, no private key and cannot place real trades.

It runs by itself on GitHub Actions every 5 minutes (`.github/workflows/paper-bot.yml` runs `bot/bot.mjs`). Each run checks prices every 15 seconds for about 4.5 minutes, then saves the fake balance and trades to `state.json` on the `data` branch.

The web page (`index.html` + `viewer.js`, hosted on Render) only shows those saved results. It reads live Solana prices from Jupiter (DexScreener as backup), simulates buys and sells with realistic swap fees, network fees, slippage and price impact, and skips risky coins (low liquidity, few holders, brand-new, concentrated holders, mint/freeze still on, lookalike or copycat tickers).

To stop the bot: GitHub → Actions → "Paper bot (fake money)" → Disable workflow.

# JIMMY bot (paper by default)

`bot/jimmy.mjs` trades one coin, JIMMY, by its exact contract address (`38M2z4UCfZEkUHFzD48vhKQhFhNyRGto8pZbLjNipump`), through Jupiter's swap API. Rules live in `bot/jimmy-config.json`. Results: `jimmy.html` on the Render site, reading `jimmy.json` on the `jimmy-data` branch.

- Holds at most one position and never adds to it (no averaging down).
- Buys only after a dip from the recent high and a bounce, never into a fast pump.
- Take profit, stop loss, trailing stop, max hold time, max slippage, max price impact.
- Daily loss limit (no more buys that day) and total loss limit (no more buys at all).

It stays on **paper (fake money)** unless the owner sets BOTH the repo variable `LIVE_TRADING=on` and the secret `BOT_PRIVATE_KEY` (a new wallet holding only bot money). It refuses the owner's main Phantom wallet.

To stop it: GitHub → Actions → "JIMMY bot" → Disable workflow. To stop live trading only: delete the `LIVE_TRADING` variable.
