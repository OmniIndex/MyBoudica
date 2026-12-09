<?php

declare(strict_types=1);

namespace OCA\BoudicaAi\Migration;

use Closure;
use OCP\DB\ISchemaWrapper;
use OCP\Migration\IOutput;
use OCP\Migration\SimpleMigrationStep;

/**
 * Meeting briefs (2026-12-09, MeetingBriefService).
 *
 * boudicaai_meeting_briefs: one row per brief sent, so a person gets at most
 * one brief per meeting occurrence (event uid + occurrence start).
 */
class Version000012Date20261209170000 extends SimpleMigrationStep {

    public function changeSchema(IOutput $output, Closure $schemaClosure, array $options): ?ISchemaWrapper {
        /** @var ISchemaWrapper $schema */
        $schema = $schemaClosure();

        if (!$schema->hasTable('boudicaai_meeting_briefs')) {
            $table = $schema->createTable('boudicaai_meeting_briefs');
            $table->addColumn('id', 'bigint', ['autoincrement' => true, 'notnull' => true]);
            $table->addColumn('user_id', 'string', ['notnull' => true, 'length' => 64]);
            // sha1 of the event UID (UIDs can be long)
            $table->addColumn('event_hash', 'string', ['notnull' => true, 'length' => 40]);
            $table->addColumn('occurrence_start', 'bigint', ['notnull' => true]);
            $table->addColumn('token', 'string', ['notnull' => false, 'length' => 64]);
            $table->addColumn('sent_at', 'bigint', ['notnull' => true]);
            $table->setPrimaryKey(['id']);
            $table->addUniqueIndex(['user_id', 'event_hash', 'occurrence_start'], 'boudicaai_mb_unique');
            return $schema;
        }
        return null;
    }
}
