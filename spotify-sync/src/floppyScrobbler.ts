import { readFileSync, writeFileSync } from 'fs';

const lastSubmittedFile = '/data/floppyLastSubmitted.txt';

// Floppy records each listen while the request is open, looking it up on MusicBrainz
// (1 request per second), so a new track can take several seconds. Sending one listen
// per request keeps every request well within Floppy's web-server time limit.
const REQUEST_TIMEOUT_MS = 3 * 60 * 1000;

interface ListenBrainzListen {
    listened_at: number;
    track_metadata: {
        artist_name: string;
        track_name: string;
        release_name?: string;
        additional_info: Record<string, unknown>;
    };
}

/**
 * Sends Spotify plays to Floppy (https://github.com/dannyvfilms/Floppy) through its
 * ListenBrainz-compatible API. Floppy skips plays it already has, and this class
 * also remembers the newest play it sent, so plays are only sent once.
 */
export class FloppyScrobbler {
    private readonly submitUrl: string;

    constructor(baseUrl: string, private token: string) {
        this.submitUrl = `${baseUrl.replace(/\/+$/, '')}/apis/listenbrainz/1/submit-listens`;
    }

    async submit(items: SpotifyApi.PlayHistoryObject[]): Promise<number> {
        const lastSubmitted = this.readLastSubmitted();
        const listens = items
            .filter(item => item.track && item.track.type === 'track')
            .map(item => toListen(item))
            .filter(listen => listen.listened_at > lastSubmitted)
            .sort((a, b) => a.listened_at - b.listened_at);

        if (listens.length === 0) {
            console.log(`Floppy: no new plays to send (${items.length} in recently played, all sent before)`);
            return 0;
        }

        console.log(`Floppy: sending ${listens.length} new plays (${items.length} in recently played)`);
        let sent = 0;
        for (const listen of listens) {
            const label = `${listen.track_metadata.artist_name} - ${listen.track_metadata.track_name}`;
            const started = Date.now();
            let response: Response;
            try {
                response = await fetch(this.submitUrl, {
                    method: 'POST',
                    headers: {
                        'Authorization': `Token ${this.token}`,
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({listen_type: 'single', payload: [listen]}),
                    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
                });
            } catch (err: any) {
                // Timeout or Floppy unreachable: stop here, the rest is retried next run.
                throw new Error(`could not send "${label}" (${err?.name === 'TimeoutError' ? 'timed out' : err?.message ?? err}); ${sent} of ${listens.length} sent, the rest is retried next run`);
            }
            const seconds = ((Date.now() - started) / 1000).toFixed(1);

            if (response.ok) {
                sent++;
                console.log(`Floppy: [${sent}/${listens.length}] ${label} (${seconds}s)`);
            } else {
                const body = (await response.text().catch(() => '')).slice(0, 300);
                const retryLater = response.status >= 500 || [401, 403, 408, 429].includes(response.status);
                if (retryLater) {
                    throw new Error(`Floppy answered ${response.status} for "${label}": ${body}; ${sent} of ${listens.length} sent, the rest is retried next run`);
                }
                // Floppy rejected this play itself; skip it so it doesn't block the plays after it.
                console.error(`Floppy: skipped "${label}", Floppy answered ${response.status}: ${body}`);
            }
            this.writeLastSubmitted(listen.listened_at);
        }

        console.log(`Floppy: done, sent ${sent} of ${listens.length} new plays (${items.length} in recently played)`);
        return sent;
    }

    private readLastSubmitted(): number {
        try {
            const value = parseInt(readFileSync(lastSubmittedFile).toString(), 10);
            return Number.isFinite(value) ? value : 0;
        } catch (err: any) {
            return 0;
        }
    }

    private writeLastSubmitted(listenedAt: number): void {
        writeFileSync(lastSubmittedFile, `${listenedAt}`);
    }
}

function toListen(item: SpotifyApi.PlayHistoryObject): ListenBrainzListen {
    const track = item.track as SpotifyApi.TrackObjectFull;
    const additionalInfo: Record<string, unknown> = {
        duration_ms: track.duration_ms,
        tracknumber: track.track_number,
        origin_url: track.external_urls?.spotify,
        spotify_id: track.external_urls?.spotify,
        isrc: track.external_ids?.isrc,
        artist_names: track.artists.map(artist => artist.name),
        media_player: 'Spotify',
        music_service: 'spotify.com',
        submission_client: 'SpotifySync',
    };
    return {
        // Spotify's played_at has milliseconds; ListenBrainz wants whole seconds.
        listened_at: Math.floor(new Date(item.played_at).getTime() / 1000),
        track_metadata: {
            artist_name: track.artists[0]?.name ?? 'Unknown Artist',
            track_name: track.name,
            release_name: track.album?.name,
            additional_info: additionalInfo,
        },
    };
}
