<?php

declare(strict_types=1);

namespace Tests\Feature;

use App\Http\Controllers\ThaMusicController;
use Illuminate\Http\Client\Request;
use Illuminate\Support\Facades\Http;
use Tests\TestCase;

final class ThaMusicTest extends TestCase
{
    private const MASTER = <<<'M3U8'
        #EXTM3U
        #EXT-X-STREAM-INF:BANDWIDTH=143000,CODECS="mp4a.40.2"
        hdntl=exp=1~hmac=ab/x-audio_dut=128000.m3u8
        #EXT-X-STREAM-INF:BANDWIDTH=285000,CODECS="mp4a.40.2"
        hdntl=exp=1~hmac=ab/x-audio_dut=256000.m3u8
        M3U8;

    public function testFillsInSignedLinks(): void
    {
        Http::preventStrayRequests();
        Http::fake([
            'api.nporadio.nl/graphql' => Http::response(['data' => ['core_channels' => ['data' => [
                ['slug' => 'npo-radio-2', 'live_audio' => ['token_url' => 'https://play-api.nporadio.nl/play/radio2']],
                ['slug' => 'npo-funx-utrecht', 'live_audio' => ['token_url' => 'https://play-api.nporadio.nl/play/utrecht']],
                ['slug' => 'npo-luister', 'live_audio' => null],
            ]]]]),
            'play-api.nporadio.nl/play/*' => static fn (Request $request) => Http::response(['playerToken' => basename($request->url())]),
            'prod.npoplayer.nl/stream-link' => static fn (Request $request) => Http::response(['stream' => ['streamURL' => 'radio2' === $request->header('Authorization')[0]
                ? 'https://radio.ak.md.npox.nl/L1/a/b.isml/index.m3u8?hdnts=exp=1~hmac=cd'
                : 'https://icecast.omroep.nl/funx-utrecht-bb-mp3', ]]),
            'radio.ak.md.npox.nl/*' => Http::response(self::MASTER),
        ]);

        $response = $this->get('/tha-music.json');

        $response->assertStatus(200);
        $response->assertHeader('Content-Type', 'application/json');
        $stations = self::stations($response->json());
        self::assertSame(
            ['url' => 'https://radio.ak.md.npox.nl/L1/a/b.isml/hdntl=exp=1~hmac=ab/x-audio_dut=256000.m3u8', 'codec' => 'aac', 'kbps' => 256, 'hls' => true, 'signed' => true],
            end($stations['NPO Radio 2']['streams']),
        );
        // stations NPO gave no HLS stream for keep just their own streams
        self::assertCount(1, array_filter(array_merge(...array_column($stations, 'streams')), static fn (array $s): bool => $s['signed'] ?? false));
        self::assertSame('https://icecast.omroep.nl/radio1-bb-mp3', $stations['NPO Radio 1']['streams'][0]['url']);
        // slashes stay readable
        self::assertStringContainsString('"https://icecast.omroep.nl/radio2-bb-mp3"', (string) $response->getContent());
    }

    public function testPageStillWorksWhenNpoIsDown(): void
    {
        Http::preventStrayRequests();
        Http::fake(['*' => Http::response('', 500)]);

        $response = $this->get('/tha-music.json');

        $response->assertStatus(200);
        $stations = self::stations($response->json());
        self::assertCount(4, $stations['NPO Radio 2']['streams']);
        self::assertSame('npo-radio-2', $stations['NPO Radio 2']['npo']);
    }

    public function testPageAndModules(): void
    {
        $this->get('/tha-music.htm')->assertStatus(200);
        foreach (['app', 'player', 'sources', 'frames', 'analysis', 'store'] as $module) {
            $this->get("/tha-music/{$module}.js")->assertStatus(200);
        }
        $this->get('/tha-music/missing.js')->assertStatus(404);
    }

    public function testStaticFilesRevalidateOnContent(): void
    {
        $response = $this->get('/tha-music/player.js');
        $etag = $response->headers->get('ETag');
        self::assertNotNull($etag);
        self::assertFalse($response->headers->has('Last-Modified'));
        $this->get('/tha-music/player.js', ['If-None-Match' => $etag])->assertStatus(304);
        $this->get('/tha-music/player.js', ['If-None-Match' => '"old"'])->assertStatus(200);
    }

    public function testVariant(): void
    {
        // Akamai: master signed in its query, variant lines carry their own token in the path
        self::assertSame(
            'https://radio.ak.md.npox.nl/L1/a/b.isml/hdntl=exp=1~hmac=ab/x-audio_dut=256000.m3u8',
            ThaMusicController::variant('https://radio.ak.md.npox.nl/L1/a/b.isml/index.m3u8?hdnts=exp=1~hmac=cd', self::MASTER, 256000),
        );
        // Akamai with plain variant lines: the master's token goes along
        self::assertSame(
            'https://radio.ak.md.npox.nl/L1/a/b.isml/b-audio_dut=256000.m3u8?hdnts=exp=1',
            ThaMusicController::variant('https://radio.ak.md.npox.nl/L1/a/b.isml/index.m3u8?hdnts=exp=1', "#EXTM3U\nb-audio_dut=256000.m3u8\n", 256000),
        );
        // the other CDN signs in the path
        self::assertSame(
            'https://radio.ft.md.npox.nl/TOKEN/L1/a/b.isml/b-audio_dut=256000.m3u8',
            ThaMusicController::variant('https://radio.ft.md.npox.nl/TOKEN/L1/a/b.isml/index.m3u8', "#EXTM3U\r\nb-audio_dut=128000.m3u8\r\nb-audio_dut=256000.m3u8\r\n", 256000),
        );
        self::assertNull(ThaMusicController::variant('https://x/index.m3u8', self::MASTER, 320000));
    }

    /**
     * @param array{sections: list<array{stations: list<array<string, mixed>>}>} $data
     *
     * @return array<string, array<string, mixed>>
     */
    private static function stations(array $data): array
    {
        $out = [];
        foreach ($data['sections'] as $section) {
            foreach ($section['stations'] as $station) {
                $out[(string) $station['name']] = $station;
            }
        }

        return $out;
    }
}
