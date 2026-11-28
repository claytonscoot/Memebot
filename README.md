# Practice Scalper (paper trading only)

A memecoin scalping bot that trades **fake money only**. It has no wallet, no private key and cannot place real trades.

It runs by itself on GitHub Actions every 5 minutes (`.github/workflows/paper-bot.yml` runs `bot/bot.mjs`). Each run checks prices every 15 seconds for about 4.5 minutes, then saves the fake balance and trades to `state.json` on the `data` branch.

The web page (`index.html` + `viewer.js`, hosted on Render) only shows those saved results. It reads live Solana prices from Jupiter (DexScreener as backup), simulates buys and sells with realistic swap fees, network fees, slippage and price impact, and skips risky coins (low liquidity, few holders, brand-new, concentrated holders, mint/freeze still on, lookalike or copycat tickers).

To stop the bot: GitHub → Actions → "Paper bot (fake money)" → Disable workflow.
