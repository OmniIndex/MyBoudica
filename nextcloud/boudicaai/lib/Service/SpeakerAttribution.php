<?php

declare(strict_types=1);

namespace OCA\BoudicaAi\Service;

use Psr\Log\LoggerInterface;

/**
 * Puts a speaker's name on each line of a call transcript.
 *
 * The call is still transcribed ONCE, from the mix of everyone's audio
 * (see JanusTranscriptionCommand: transcribing each person's track on its
 * own made Whisper invent text for the quiet tracks). Whisper's timed
 * segments of that mix are then matched against each person's own track:
 * for every segment, the track that is loudest during that segment is the
 * person speaking. Nothing is ever generated from a single track; the
 * tracks are only measured.
 *
 * Loudness comes from ffmpeg (astats RMS level per 100 ms frame). A track
 * starts when its owner started publishing, so its frames are shifted by
 * the same offset the mix used (MjrAudioExtractor::mixAudioFiles).
 *
 * A segment where every track is quieter than SILENCE_DB is labelled
 * "Unknown speaker" rather than given to whichever was least quiet.
 * When two people talk at once, the louder one gets the line.
 */
class SpeakerAttribution {
    private const FRAME_SECONDS = 0.1;
    private const SILENCE_DB = -50.0;
    private const FLOOR_DB = -120.0;
    public const UNKNOWN = 'Unknown speaker';

    private LoggerInterface $logger;

    public function __construct(LoggerInterface $logger) {
        $this->logger = $logger;
    }

    /**
     * RMS level (dB) of a 16 kHz mono WAV per 100 ms frame.
     * @return float[] index = frame number from the track's own start
     */
    public function levels(string $wavFile): array {
        $out = sys_get_temp_dir() . '/levels-' . uniqid('', true) . '.txt';
        $filter = 'asetnsamples=n=1600:p=0,astats=metadata=1:reset=1,'
            . 'ametadata=mode=print:key=lavfi.astats.Overall.RMS_level:file=' . $out;
        $cmd = sprintf(
            'ffmpeg -nostats -loglevel error -i %s -af %s -f null - 2>&1',
            escapeshellarg($wavFile),
            escapeshellarg($filter)
        );
        exec($cmd, $output, $rc);
        $levels = [];
        try {
            if ($rc !== 0 || !is_readable($out)) {
                $this->logger->warning('Boudica speakers: could not measure ' . basename($wavFile) . ': ' . implode(' | ', $output));
                return [];
            }
            $fh = fopen($out, 'r');
            while (($line = fgets($fh)) !== false) {
                if (str_starts_with($line, 'lavfi.astats.Overall.RMS_level=')) {
                    $v = trim(substr($line, strlen('lavfi.astats.Overall.RMS_level=')));
                    $levels[] = is_numeric($v) ? max((float)$v, self::FLOOR_DB) : self::FLOOR_DB;
                }
            }
            fclose($fh);
        } finally {
            @unlink($out);
        }
        return $levels;
    }

    /**
     * @param array $segments Whisper segments: [['start'=>s, 'end'=>s, 'text'=>...], ...]
     *                        (seconds from the start of the mix)
     * @param array $tracks   [['label'=>name, 'offset'=>seconds after the mix start, 'levels'=>float[]], ...]
     * @return array [['speaker'=>label, 'text'=>...], ...] one entry per segment
     */
    public function attribute(array $segments, array $tracks): array {
        $out = [];
        foreach ($segments as $seg) {
            $text = trim((string)($seg['text'] ?? ''));
            if ($text === '') {
                continue;
            }
            $start = (float)($seg['start'] ?? 0);
            $end = max((float)($seg['end'] ?? $start), $start + self::FRAME_SECONDS);

            if (count($tracks) === 1) {
                $out[] = ['speaker' => $tracks[0]['label'], 'text' => $text];
                continue;
            }

            $best = null;
            $bestDb = self::FLOOR_DB;
            foreach ($tracks as $t) {
                $db = $this->meanLevel($t['levels'], $start - $t['offset'], $end - $t['offset']);
                if ($db > $bestDb) {
                    $bestDb = $db;
                    $best = $t['label'];
                }
            }
            $out[] = ['speaker' => ($best !== null && $bestDb >= self::SILENCE_DB) ? $best : self::UNKNOWN, 'text' => $text];
        }
        return $out;
    }

    /** Joins consecutive lines by the same speaker: "Name: text" per turn. */
    public function format(array $lines): string {
        $turns = [];
        foreach ($lines as $l) {
            $n = count($turns);
            if ($n > 0 && $turns[$n - 1]['speaker'] === $l['speaker']) {
                $turns[$n - 1]['text'] .= ' ' . $l['text'];
            } else {
                $turns[] = $l;
            }
        }
        return implode("\n", array_map(static fn($t) => $t['speaker'] . ': ' . $t['text'], $turns));
    }

    /** Mean power over [from, to) seconds of a track, in dB. */
    private function meanLevel(array $levels, float $from, float $to): float {
        $n = count($levels);
        $a = max(0, (int)floor($from / self::FRAME_SECONDS));
        $b = min($n, (int)ceil($to / self::FRAME_SECONDS));
        if ($b <= $a) {
            return self::FLOOR_DB;
        }
        $sum = 0.0;
        for ($i = $a; $i < $b; $i++) {
            $sum += 10 ** ($levels[$i] / 10);
        }
        $mean = $sum / ($b - $a);
        return $mean > 0 ? max(10 * log10($mean), self::FLOOR_DB) : self::FLOOR_DB;
    }
}
