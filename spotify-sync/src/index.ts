import cors from 'cors';
import express from 'express';
import { readFileSync, writeFileSync } from 'fs';
import SpotifyWebApi from 'spotify-web-api-node';
import { FloppyScrobbler } from './floppyScrobbler';
import { PlaylistSyncService } from './playlistSync';

function requireEnv(name: string, value: string | undefined): string {
    if (!value) {
        throw new Error(`Missing required environment variable: ${name}`);
    }
    return value;
}

const clientId = requireEnv('CLIENT_ID', process.env.CLIENT_ID);
const clientSecret = requireEnv('CLIENT_SECRET', process.env.CLIENT_SECRET);
const redirectUri = requireEnv('REDIRECT_URI', process.env.REDIRECT_URI);
const playlistId = requireEnv('PLAYLIST_ID', process.env.PLAYLIST_ID);
const market = requireEnv('MARKET_ID', process.env.MARKET_ID);

// Optional: send every play to Floppy as well (both must be set).
const floppyUrl = process.env.FLOPPY_URL;
const floppyToken = process.env.FLOPPY_TOKEN;
const floppyScrobbler = floppyUrl && floppyToken ? new FloppyScrobbler(floppyUrl, floppyToken) : undefined;
if (floppyScrobbler) {
    console.log('Plays will be sent to Floppy at', floppyUrl);
}

const spotifyApi = new SpotifyWebApi({clientId, clientSecret, redirectUri});
const playlistSyncService = new PlaylistSyncService(spotifyApi, playlistId, market, floppyScrobbler);

let code: string | undefined;

const app = express();
app.use(cors());

app.get('/', async (req, res) => {
    try {
        code = typeof req.query.code === 'string' ? req.query.code : undefined;
        await login();
        res.sendStatus(200);
    } catch (err) {
        console.error('Something went wrong when retrieving an access token', err);
        res.sendStatus(500);
    }
});

app.get('/run', async (req, res) => {
    try {
        await login();
        playlistSyncService.playlistSync().catch(err => console.error('Failed to do my job', err));
        res.sendStatus(200);
    } catch (err) {
        const authorizeURL = getCode();
        res.send(`Authorize yourself with this url: ${authorizeURL}`);
    }
});

app.get('/stats', (_, res) => {
    res.send(playlistSyncService.getStats());
});

app.get('/reset', (_, res) => {
    res.send(playlistSyncService.reset());
});

app.get('/force', (req, res) => {
    if (!req.query.date) {
        res.send('Please set `date` as queryParameter, like ?date=2026-01-01T00:00:00.000Z')
        return;
    }
    res.send(playlistSyncService.force(new Date(req.query.date as string)));
});

function getCode(): string {
    return spotifyApi.createAuthorizeURL(['user-library-read', 'user-library-modify', 'playlist-modify-private', 'playlist-modify-public', 'user-read-recently-played'],
        'my-random-state');
}

interface Codes {
    accessToken: string;
    refreshToken: string;
}

function retrieveOldCodes(): Codes | undefined {
    try {
        const prevCodes = JSON.parse(readFileSync('/data/accesscodes.txt').toString());
        if (prevCodes) {
            return prevCodes;
        }
    } catch (err: any) {
    }
    return undefined;
}

function writeCodes(codes: Codes): void {
    writeFileSync('/data/accesscodes.txt', JSON.stringify(codes));
}

function discardCodes(): void {
    try {
        writeFileSync('/data/accesscodes.txt', '');
    } catch (err) {
        console.error('Failed to discard stored tokens', err);
    }
    spotifyApi.resetAccessToken();
    spotifyApi.resetRefreshToken();
}

async function login(): Promise<void> {
    if (!spotifyApi.getRefreshToken()) {
        try {
            const oldCodes = retrieveOldCodes();
            if (oldCodes) {
                spotifyApi.setAccessToken(oldCodes.accessToken);
                spotifyApi.setRefreshToken(oldCodes.refreshToken);
            } else if (code) {
                const data = await spotifyApi.authorizationCodeGrant(code);
                console.log('The access token expires in ' + data.body['expires_in']);

                const newCodes: Codes = {accessToken: data.body['access_token'], refreshToken: data.body['refresh_token']};

                writeCodes(newCodes);

                spotifyApi.setAccessToken(newCodes.accessToken);
                spotifyApi.setRefreshToken(newCodes.refreshToken);
            } else {
                console.log('Authorize yourself with this url:', getCode());
                throw new Error('No code');
            }
        } catch (err) {
            console.error('Something went wrong when retrieving an access token', err);
        }
    } else {
        try {
            const data = await spotifyApi.refreshAccessToken();
            spotifyApi.setAccessToken(data.body['access_token']);
            if (data.body['refresh_token']) {
                spotifyApi.setRefreshToken(data.body['refresh_token']);
            }
            const accessToken = spotifyApi.getAccessToken();
            const refreshToken = spotifyApi.getRefreshToken();
            if (accessToken && refreshToken) {
                writeCodes({accessToken, refreshToken});
            } else {
                throw new Error('Missing access or refresh token after refresh');
            }
        } catch (err: any) {
            const isInvalidGrant =
                err?.error === 'invalid_grant' ||
                err?.message?.includes('invalid_grant') ||
                (err?.statusCode === 400 && err?.error?.error === 'invalid_grant');
            if (isInvalidGrant) {
                console.error('Refresh token has expired (invalid_grant). Discarding stored tokens and requiring re-authorization.');
                discardCodes();
                console.log('Re-authorize the app with this URL:', getCode());
                throw new Error('invalid_grant: refresh token expired, re-authorization required');
            }
            console.error('Something went wrong when refreshing an access token', err);
        }
    }
}

console.log('Listening on 8833');
app.listen(8833);
login().then(() => console.log('Logged in!')).catch(err => console.error('Failed to log in', err.message));
