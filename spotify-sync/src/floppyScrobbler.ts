import { readFileSync, writeFileSync } from 'fs';

const lastSubmittedFile = '/data/floppyLastSubmitted.txt';

// Floppy's ListenBrainz-compatible endpoint accepts at most 1000 listens per request.
const MAX_LISTENS_PER_REQUEST = 1000;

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
            console.log('Floppy: no new plays to send');
            return 0;
        }

        for (let i = 0; i < listens.length; i += MAX_LISTENS_PER_REQUEST) {
            const batch = listens.slice(i, i + MAX_LISTENS_PER_REQUEST);
            const response = await fetch(this.submitUrl, {
                method: 'POST',
                headers: {
                    'Authorization': `Token ${this.token}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({listen_type: 'import', payload: batch}),
            });
            if (!response.ok) {
                const body = await response.text().catch(() => '');
                throw new Error(`Floppy answered ${response.status}: ${body.slice(0, 300)}`);
            }
            this.writeLastSubmitted(batch[batch.length - 1].listened_at);
        }

        console.log(`Floppy: sent ${listens.length} plays`);
        listens.forEach(listen => console.log('-', listen.track_metadata.artist_name, '-', listen.track_metadata.track_name));
        return listens.length;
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
