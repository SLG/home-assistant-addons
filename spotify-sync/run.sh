#!/usr/bin/with-contenv bashio
set +u

export CLIENT_ID=$(bashio::config 'client_id')
export CLIENT_SECRET=$(bashio::config 'client_secret')
export REDIRECT_URI=$(bashio::config 'redirect_uri')
export PLAYLIST_ID=$(bashio::config 'playlist_id')
export MARKET_ID=$(bashio::config 'market')
if bashio::config.has_value 'floppy_url' && bashio::config.has_value 'floppy_token'; then
  export FLOPPY_URL=$(bashio::config 'floppy_url')
  export FLOPPY_TOKEN=$(bashio::config 'floppy_token')
fi

npm run start
