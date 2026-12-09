<?php

declare(strict_types=1);

namespace OCA\BoudicaAi\Migration;

use Closure;
use OCP\DB\ISchemaWrapper;
use OCP\Migration\IOutput;
use OCP\Migration\SimpleMigrationStep;

/**
 * Call action items in each owner's Tasks list (2026-12-09, ActionTaskService).
 *
 * boudicaai_action_items: one row per owned action item of a recorded call,
 * with the to-do Boudica wrote for it in the owner's "Boudica" task list.
 * status: open | done (ticked in Tasks) | removed (to-do deleted by its owner).
 *
 * boudicaai_call_transcripts.speaker_users: the named transcript's speaker
 * label => user id map, kept so re-running the items for a call
 * (occ boudicaai:action-items) matches owners exactly as the first run did.
 */
class Version000011Date20261209120000 extends SimpleMigrationStep {

    public function changeSchema(IOutput $output, Closure $schemaClosure, array $options): ?ISchemaWrapper {
        /** @var ISchemaWrapper $schema */
        $schema = $schemaClosure();

        if (!$schema->hasTable('boudicaai_action_items')) {
            $table = $schema->createTable('boudicaai_action_items');
            $table->addColumn('id', 'bigint', ['autoincrement' => true, 'notnull' => true]);
            $table->addColumn('call_transcript_id', 'bigint', ['notnull' => true]);
            $table->addColumn('token', 'string', ['notnull' => true, 'length' => 64]);
            $table->addColumn('owner_user_id', 'string', ['notnull' => true, 'length' => 64]);
            $table->addColumn('task', 'text', ['notnull' => true]);
            // sha1 of the task text, for "never write the same item twice"
            $table->addColumn('task_hash', 'string', ['notnull' => true, 'length' => 40]);
            $table->addColumn('calendar_id', 'bigint', ['notnull' => false]);
            $table->addColumn('object_uri', 'string', ['notnull' => false, 'length' => 255]);
            $table->addColumn('status', 'string', ['notnull' => true, 'length' => 16, 'default' => 'open']);
            // The line shown above open items at the next call, in the call's language.
            $table->addColumn('raise_header', 'string', ['notnull' => false, 'length' => 255]);
            $table->addColumn('created_at', 'bigint', ['notnull' => true]);
            $table->addColumn('closed_at', 'bigint', ['notnull' => false]);
            // The call row in which the item was last raised (at most once per call).
            $table->addColumn('last_raised_row', 'bigint', ['notnull' => false]);
            $table->setPrimaryKey(['id']);
            $table->addUniqueIndex(['call_transcript_id', 'owner_user_id', 'task_hash'], 'boudicaai_ai_unique');
            $table->addIndex(['token', 'status'], 'boudicaai_ai_token_status');
        }

        if ($schema->hasTable('boudicaai_call_transcripts')) {
            $table = $schema->getTable('boudicaai_call_transcripts');
            if (!$table->hasColumn('speaker_users')) {
                $table->addColumn('speaker_users', 'text', ['notnull' => false]);
            }
        }

        return $schema;
    }
}
