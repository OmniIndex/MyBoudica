<?php

declare(strict_types=1);

namespace OCA\BoudicaAi\Service;

/**
 * AI-generated text marker (EU AI Act Art. 50(2)), for Boudica's posts that
 * are not answers to a mention (ActionTaskService). Same invisible signature
 * as TalkBotInvokeListener::aiMark() and the chat UIs (src/ai_text_mark.hpp,
 * /api/boudica/detect): U+2063, 16 bits of 0xB0DA (U+200B = 0, U+2060 = 1),
 * U+2063 - after a sentence end in prose, at most one per 300 characters,
 * never inside code. Keep the two copies the same.
 */
final class AiMark {
    public static function mark(string $text): string {
        static $mark = null;
        if ($mark === null) {
            $mark = "\u{2063}";
            for ($b = 15; $b >= 0; $b--) {
                $mark .= ((0xB0DA >> $b) & 1) ? "\u{2060}" : "\u{200B}";
            }
            $mark .= "\u{2063}";
        }
        $parts = preg_split('/(```[\s\S]*?```|`[^`\n]*`)/u', $text, -1, PREG_SPLIT_DELIM_CAPTURE);
        if ($parts === false) {
            return $text;
        }
        $since = 300;   // so the first sentence end is marked
        for ($i = 0; $i < count($parts); $i += 2) {
            $lines = explode("\n", $parts[$i]);
            foreach ($lines as $k => $line) {
                if (preg_match('/^\s*(\||#)|^( {4}|\t)/u', $line)) {
                    continue;
                }
                if (!preg_match_all('/[.!?;:](?=\s|$)|[。！？]/u', $line, $m, PREG_OFFSET_CAPTURE)) {
                    $since += strlen($line);
                    continue;
                }
                $out = '';
                $last = 0;
                foreach ($m[0] as $hit) {
                    $pos = $hit[1] + strlen($hit[0]);
                    if ($since + $pos - $last >= 300) {
                        $out .= substr($line, $last, $pos - $last) . $mark;
                        $since = 0;
                        $last = $pos;
                    }
                }
                $since += strlen($line) - $last;
                if ($last > 0) {
                    $lines[$k] = $out . substr($line, $last);
                }
            }
            $parts[$i] = implode("\n", $lines);
        }
        return implode('', $parts);
    }
}
