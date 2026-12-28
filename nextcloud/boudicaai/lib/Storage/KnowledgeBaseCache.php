<?php

declare(strict_types=1);

namespace OCA\BoudicaAi\Storage;

use OC\Files\Cache\Wrapper\CacheWrapper;

/** Drops Boudica's own files from what Nextcloud already has listed. */
class KnowledgeBaseCache extends CacheWrapper {
    protected function formatCacheEntry($entry) {
        return KnowledgeBaseStorage::internal((string)($entry['path'] ?? '')) ? false : $entry;
    }
}
