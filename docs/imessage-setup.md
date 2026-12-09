# iMessage setup

From nothing to Tomo's first reply on iMessage. Everything here happens on the Mac that runs Tomo.

You need macOS 14 (Sonoma) or newer, and about fifteen minutes.

## 1. Decide which address Tomo uses

Tomo and you are two people in the conversation: you text from your address, Tomo receives and answers on its own. So the Mac that runs Tomo must not use your everyday number or email in Messages. Tomo skips every message this Mac's account sent itself, and to that account, a message from your own address *is* one it sent.

**Recommended: give Tomo its own Apple ID.** Create a new Apple ID, and sign in to it in Messages on this Mac (Messages → Settings → iMessage). Nothing else to configure. Group chats work, messages Tomo starts come from Tomo's address, and Tomo never sees your own conversations.

**Also possible: your own Apple ID, set up for Tomo.** This works if you have an address you are happy to give Tomo alone (a second phone number, or an email on your Apple ID you don't text from). On this Mac, in Messages → Settings → iMessage:

1. **You can be reached for messages at:** keep only the address for Tomo. Untick every number and email you use yourself.
2. **Start new conversations from:** choose the address for Tomo.

Your phone and other devices stay as they are. What to expect with this setup:

- **Group chats mostly don't work.** In a group, what you write comes from your Apple ID, so on this Mac it is "sent by me" and Tomo never sees it, including the group secret that activates Tomo there. Tomo's own messages in a group show as you.
- **Tomo can read your messages.** This Mac keeps syncing your account's message history, and Tomo has Full Disk Access to it. It still only answers you, but everything synced is on this disk.
- If "Start new conversations from" is left on your own address, messages Tomo starts (a reminder to someone, a scheduled message) go out as you.

If you can, use a separate Apple ID.

### If it's set up wrong

You text Tomo and nothing happens, with no error. `tomo status` warns when this Mac receives messages at one of your own addresses, and the log says the same. Tomo also ignores anything this Mac receives at your own addresses: those messages are meant for you, and its own replies to you come back that way, so it never answers itself.

## 2. Open Messages once

Open Messages on this Mac, sign in to iMessage with the account from step 1, and send or receive one message. That creates the message database (`~/Library/Messages/chat.db`) Tomo reads.

## 3. Install imsg

Tomo reads and sends iMessages through [imsg](https://github.com/openclaw/imsg). With [Homebrew](https://brew.sh):

```bash
brew install steipete/tap/imsg
imsg --version
```

If you install it somewhere else, set its full path in `tomo config` → Channels → iMessage → imsg CLI settings.

## 4. Give Full Disk Access

Messages keeps its database in a protected folder; only a program with Full Disk Access may read it. The permission goes to **the program that starts Tomo**, not to imsg:

- **You run `tomo start` in a terminal:** give it to that terminal app (Terminal, iTerm, …).
- **Tomo starts at login (the LaunchAgent `tomo init` offers):** give it to the `node` program Tomo runs on. When the permission is missing, `tomo status` names the program and its path; with Homebrew it is usually `/opt/homebrew/opt/node@22/bin/node`.

System Settings → Privacy & Security → Full Disk Access → **+**. For `node`, press ⌘⇧G in the file picker and paste the path. Then `tomo restart`.

A Homebrew upgrade of node can make macOS forget the permission; if iMessage stops after an upgrade, remove the entry and add it again.

## 5. Allow Messages automation

Sending goes through Messages by Apple Events. The first time Tomo sends, macOS asks whether the program that runs Tomo may control Messages: click **Allow**. If nobody is at the Mac when that happens, the question waits and Tomo can receive but not answer.

To check or fix it later: System Settings → Privacy & Security → Automation → the program from step 4 → **Messages** on.

Contacts access is optional: with it, Tomo sees names instead of numbers.

## 6. Tell Tomo who you are

In `tomo init` (or `tomo config` → Owner), enter **your own** number or email, the ones you text from, not Tomo's. Your phone may send from your number and your Mac or iPad from your email; enter both, separated by commas.

Then start Tomo (`tomo start`, or let the LaunchAgent start it) and text Tomo's address from your phone.

## Optional: the full experience

Typing indicators, read receipts, tapbacks Tomo sends, threaded replies, editing and unsending, and renaming groups need imsg's helper inside Messages.app. That requires turning off System Integrity Protection, which lowers the Mac's security, and running `imsg launch` after each restart. Without it, Tomo sends and receives normally. See [imsg's Advanced IMCore guide](https://github.com/openclaw/imsg/blob/main/docs/advanced-imcore.md) before you decide.

## Group chats

Add Tomo's address to a group, then send the group secret from `tomo init` (also in `tomo config` → Group chats) in that group. Tomo then reads along and answers when it is useful. With your own Apple ID, see the limits in step 1.

## When something is wrong

- `tomo doctor`: checks imsg, the database permission from your terminal, your owner address and what the running Tomo reported, with a fix for each problem.
- `tomo status`: each channel, and why one is down.
- `tomo logs`: the details.
- No reply and nothing in `tomo status`: the address you text from is not the one you entered in step 6. The log names the address it ignored, once an hour.
