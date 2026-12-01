# Migration Assistant

SillyTavern extension + server plugin that migrates **CharacterAI data exports** (`Username.zip` or `message.json`) into SillyTavern, with review checkpoints for chat sorting, character matching, automatic and manual character search, and optional persona imports from `character.json`.

## Install

## Web Extension
1. In SillyTavern, open the "Extensions" menu
2. Click "Install extension"
3. Paste in ``https://github.com/funcoder2057/st-migrationassistant`` and ``main`` or another branch
4. Click either "Install for all users" or "Install just for me", depending on your needs.

## Server Plugin
1. In 'Releases', download the st-migrationassistant.zip release
2. Extract it into the plugins folder
3. Ensure ServerPlugins are enabled in ``config.yaml`` in SillyTavern's configs
4. Restart the Server

## Cloudflare / FlareSolverr (optional)
If automatic search fails with HTTP 403, Cloudflare is blocking the request. Run [FlareSolverr](https://github.com/FlareSolverr/FlareSolverr), then in the Auto Search stage enter its address (for example `192.168.1.20:8191`) and press "Test connection". Searches are then made through it. Your session cookie and search text are passed to that FlareSolverr instance, so only use one you control. See `API.md` for details.

# Design
The plugin uses a simple, user friendly design in order to make the migration process simple and easy to understand for users. It provides choices to import characters manually, as well as automatically.

Chats are automatically collated and organised by chat ID, and then by character. This makes the migration process easy as it will sort all chats by character.