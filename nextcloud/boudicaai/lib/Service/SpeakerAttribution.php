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
     * @param array $segments Whisper segments: [['start'=>s, 'end'=>s, 'text'=>...,
     *                        'words'=>[['start','end','word'], ...] (optional)], ...]
     *                        (seconds from the start of the mix)
     * @param array $tracks   [['label'=>name, 'offset'=>seconds after the mix start, 'levels'=>float[]], ...]
     * @return array [['speaker'=>label, 'text'=>...], ...] in order
     *
     * With per-word times (whisper word_timestamps), each WORD goes to the
     * loudest track, so a segment that spans two people is split where the
     * speaker changes. Seen on ts-1 12-08: a whole two-person call came
     * back as one segment, and naming per segment gave all of it to one
     * person. Without word times, each segment gets one name as before.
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

            if (!empty($seg['words']) && is_array($seg['words'])) {
                foreach ($this->attributeWords($seg['words'], $tracks) as $run) {
                    $out[] = $run;
                }
                continue;
            }

            $out[] = ['speaker' => $this->loudest($tracks, $start, $end) ?? self::UNKNOWN, 'text' => $text];
        }
        return $out;
    }

    /** Short runs of this many words or fewer, lasting under SHORT_RUN_SECONDS, are treated as blips. */
    private const SHORT_RUN_WORDS = 2;
    private const SHORT_RUN_SECONDS = 0.7;

    /**
     * Names each word, then joins words into runs by speaker.
     *  - A word where every track is quiet keeps the speaker before it
     *    (or after it, at the start); only if no word in the segment can
     *    be placed is the run "Unknown speaker".
     *  - A blip (<= 2 words, < 0.7 s) between two runs of the same person
     *    is given to that person: a cough or a short overlap must not cut
     *    a sentence in three.
     */
    private function attributeWords(array $words, array $tracks): array {
        $ws = [];
        foreach ($words as $w) {
            $t = (string)($w['word'] ?? '');
            if (trim($t) === '') {
                continue;
            }
            $s = (float)($w['start'] ?? 0);
            $e = max((float)($w['end'] ?? $s), $s + self::FRAME_SECONDS);
            $ws[] = ['speaker' => $this->loudest($tracks, $s, $e), 'word' => $t, 'start' => $s, 'end' => $e];
        }
        if (empty($ws)) {
            return [];
        }

        // Quiet words: carry the previous speaker forward, then fill any
        // leading gap from the first placed word.
        $prev = null;
        foreach ($ws as $i => $w) {
            if ($w['speaker'] === null) {
                $ws[$i]['speaker'] = $prev;
            } else {
                $prev = $w['speaker'];
            }
        }
        $first = null;
        foreach ($ws as $w) {
            if ($w['speaker'] !== null) {
                $first = $w['speaker'];
                break;
            }
        }
        foreach ($ws as $i => $w) {
            if ($w['speaker'] === null) {
                $ws[$i]['speaker'] = $first ?? self::UNKNOWN;
            }
        }

        $runs = $this->runs($ws);
        // Blips between two runs of the same person.
        for ($i = 1; $i < count($runs) - 1; $i++) {
            $r = $runs[$i];
            if ($runs[$i - 1]['speaker'] === $runs[$i + 1]['speaker']
                && count($r['words']) <= self::SHORT_RUN_WORDS
                && ($r['end'] - $r['start']) < self::SHORT_RUN_SECONDS) {
                foreach ($r['words'] as $k => $_) {
                    $runs[$i]['words'][$k]['speaker'] = $runs[$i - 1]['speaker'];
                }
            }
        }
        $flat = [];
        foreach ($runs as $r) {
            foreach ($r['words'] as $w) {
                $flat[] = $w;
            }
        }

        $out = [];
        foreach ($this->runs($flat) as $r) {
            $text = trim(implode('', array_map(static fn($w) => $w['word'], $r['words'])));
            if ($text !== '') {
                $out[] = ['speaker' => $r['speaker'], 'text' => $text];
            }
        }
        return $out;
    }

    /** Consecutive words with the same speaker. */
    private function runs(array $ws): array {
        $runs = [];
        foreach ($ws as $w) {
            $n = count($runs);
            if ($n > 0 && $runs[$n - 1]['speaker'] === $w['speaker']) {
                $runs[$n - 1]['words'][] = $w;
                $runs[$n - 1]['end'] = $w['end'];
            } else {
                $runs[] = ['speaker' => $w['speaker'], 'words' => [$w], 'start' => $w['start'], 'end' => $w['end']];
            }
        }
        return $runs;
    }

    /** A quiet loudest track still wins when every other track is this much quieter... */
    private const CLEAR_LEAD_DB = 20.0;
    /** ...as long as it is above this (anything lower is treated as nothing). */
    private const FAINT_DB = -70.0;

    /**
     * Label of the loudest track over [start, end) of the mix, or null if
     * nobody can be told apart.
     *
     * Whisper's word times can be ~0.5-1 s off; a word's window may then
     * catch only the quiet edge of its speaker's audio (measured 12-08: a
     * real word at -53.7 dB on its speaker's track, the other track
     * silent). So a quiet loudest track still counts when all others are
     * at least CLEAR_LEAD_DB quieter; two faint tracks close together
     * stay undecided.
     */
    private function loudest(array $tracks, float $start, float $end): ?string {
        $best = null;
        $bestDb = self::FLOOR_DB;
        $secondDb = self::FLOOR_DB;
        foreach ($tracks as $t) {
            $db = $this->meanLevel($t['levels'], $start - $t['offset'], $end - $t['offset']);
            if ($db > $bestDb) {
                $secondDb = $bestDb;
                $bestDb = $db;
                $best = $t['label'];
            } elseif ($db > $secondDb) {
                $secondDb = $db;
            }
        }
        if ($best === null) {
            return null;
        }
        if ($bestDb >= self::SILENCE_DB) {
            return $best;
        }
        return ($bestDb >= self::FAINT_DB && $bestDb - $secondDb >= self::CLEAR_LEAD_DB) ? $best : null;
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
