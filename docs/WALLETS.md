# LMEOW wallets

The web wallet, the Chrome extension and the Android wallet share one design. The 24 words stay locked with the password. A site never receives the password, the words, or the keys.

The Wallet tab is the web wallet. Settings and the unlock screen can download the password-encrypted wallet file. That file is useless without the password. The recovery phrase itself is not downloaded.

## Download

The node RPC stays on this computer. Wallets on another computer reach it through the launchpad at `/rpc`.

The Wallet tab offers both files:

- `/download/lmeow-wallet-chrome.zip`
- `/download/lmeow-wallet.apk`

Pack them with `npm run pack-wallets`.

## Chrome extension

1. Download the zip from the Wallet tab, or run `npm run pack-wallets`.
2. Extract the zip. Open `chrome://extensions`, turn on Developer mode, choose Load unpacked, and select the extracted folder that contains `manifest.json`.
3. Create or restore a wallet. The default node is `https://legendary.devbyclaw.com/rpc`. On this machine the wallet can also use `http://127.0.0.1:29332`.
4. Open the launchpad, click **Connect wallet**, then **Connect LMEOW Wallet**. The page calls `window.lmeow.request`.

The injected provider:

| Method | What it does |
|---|---|
| `lmeow_requestAccounts` | Asks the user to connect this site and returns the address |
| `lmeow_accounts` | Returns the connected address, or an empty list |
| `lmeow_network` | Returns the wallet network and node URL |
| `lmeow_signAndSend` | Shows a confirm window, signs, and submits the transaction |
| `lmeow_disconnect` | Drops the site connection |

## Android wallet

The Android app is the same wallet UI in a WebView, plus a dApp browser. The dApp browser injects the same `window.lmeow` provider, so the launchpad can connect the way it does with the extension.

Download the APK from the Wallet tab. Build a debug APK with `bash scripts/android/build.sh`, then run `npm run pack-wallets`.

## Basic functions

Create, restore, unlock, lock, send, receive, switch accounts derived from the same 24 words, add Account 2 and later accounts, rename accounts, reveal the recovery phrase after the password, change network RPC, and approve dApp transactions. The recovery phrase must stay private.
