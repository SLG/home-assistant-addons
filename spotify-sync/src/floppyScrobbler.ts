import { readFileSync, writeFileSync } from 'fs';

const lastSubmittedFile = '/data/floppyLastSubmitted.txt';

// Floppy records each listen while the request is open, looking it up on MusicBrainz
// (1 request per second), so a new track can take several seconds. Sending one listen
// per request keeps every request well within Floppy's web-server time limit.
const REQUEST_TIMEOUT_MS = 3 * 60 * 1000;

// A track by an artist Floppy hasn't seen yet can take longer than the 60 seconds the
// nginx in front of Floppy waits, so nginx answers 504 while Floppy keeps working and
// usually still records the play. In that case, check Floppy's history for the play.
const GATEWAY_TIMEOUT_STATUSES = [502, 504];
const CONFIRM_POLL_MS = 15 * 1000;
const CONFIRM_MAX_WAIT_MS = 4 * 60 * 1000;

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
    private readonly apiUrl: string;
    private username?: string;

    constructor(baseUrl: string, private token: string) {
        this.apiUrl = `${baseUrl.replace(/\/+$/, '')}/apis/listenbrainz/1`;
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
                response = await fetch(`${this.apiUrl}/submit-listens`, {
                    method: 'POST',
                    headers: {
                        'Authorization': `Token ${this.token}`,
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({listen_type: 'single', payload: [listen]}),
                    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
                });
            } catch (err: any) {
                if (err?.name !== 'TimeoutError') {
                    // Floppy unreachable: stop here, the rest is retried next run.
                    throw new Error(`could not send "${label}" (${err?.message ?? err}); ${sent} of ${listens.length} sent, the rest is retried next run`);
                }
                response = new Response(null, {status: 504, statusText: 'timed out'});
            }

            if (response.ok) {
                sent++;
                console.log(`Floppy: [${sent}/${listens.length}] ${label} (${secondsSince(started)}s)`);
            } else if (GATEWAY_TIMEOUT_STATUSES.includes(response.status)) {
                await response.body?.cancel().catch(() => undefined);
                console.log(`Floppy: [${sent + 1}/${listens.length}] ${label}: no answer in time (${response.status}), checking whether Floppy still records it...`);
                if (!await this.waitUntilRecorded(listen.listened_at)) {
                    throw new Error(`"${label}" did not show up in Floppy within ${CONFIRM_MAX_WAIT_MS / 60000} minutes; ${sent} of ${listens.length} sent, the rest is retried next run`);
                }
                sent++;
                console.log(`Floppy: [${sent}/${listens.length}] ${label} (recorded after ${secondsSince(started)}s)`);
            } else {
                const body = describeBody(await response.text().catch(() => ''));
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

    /** Polls Floppy's history until a play with this timestamp shows up, or gives up. */
    private async waitUntilRecorded(listenedAt: number): Promise<boolean> {
        const deadline = Date.now() + CONFIRM_MAX_WAIT_MS;
        while (Date.now() < deadline) {
            try {
                if (await this.isRecorded(listenedAt)) {
                    return true;
                }
            } catch (err: any) {
                // Floppy is still busy; keep trying until the deadline.
            }
            await new Promise(resolve => setTimeout(resolve, CONFIRM_POLL_MS));
        }
        return false;
    }

    private async isRecorded(listenedAt: number): Promise<boolean> {
        const username = await this.getUsername();
        // min_ts and max_ts are exclusive.
        const url = `${this.apiUrl}/user/${encodeURIComponent(username)}/listens?min_ts=${listenedAt - 1}&max_ts=${listenedAt + 1}&count=10`;
        const response = await this.get(url);
        const listens: { listened_at: number }[] = response?.payload?.listens ?? [];
        return listens.some(listen => listen.listened_at === listenedAt);
    }

    private async getUsername(): Promise<string> {
        if (!this.username) {
            const response = await this.get(`${this.apiUrl}/validate-token`);
            if (!response?.valid || !response?.user_name) {
                throw new Error('Floppy did not accept the token');
            }
            this.username = response.user_name as string;
        }
        return this.username;
    }

    private async get(url: string): Promise<any> {
        const response = await fetch(url, {
            headers: {'Authorization': `Token ${this.token}`},
            signal: AbortSignal.timeout(60 * 1000),
        });
        if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            throw new Error(`Floppy answered ${response.status}`);
        }
        return response.json();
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

function secondsSince(started: number): string {
    return ((Date.now() - started) / 1000).toFixed(1);
}

/** Error bodies from nginx are HTML pages; keep only their text, on one line. */
function describeBody(body: string): string {
    const text = body.replace(/<title>.*?<\/title>/is, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    return text.slice(0, 200) || '(empty response)';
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
