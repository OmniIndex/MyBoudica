<?php

namespace OCA\BoudicaCode\Migration;

use Closure;
use OCP\DB\ISchemaWrapper;
use OCP\DB\Types;
use OCP\Migration\IOutput;
use OCP\Migration\SimpleMigrationStep;

/**
 * Activity log queue (2026-12-05, Service/ActivityLog.php): events wait here
 * until the SendActivity job has delivered them to Boudica.
 */
class Version014000Date20261205000000 extends SimpleMigrationStep {

    public function changeSchema(IOutput $output, Closure $schemaClosure, array $options): ?ISchemaWrapper {
        /** @var ISchemaWrapper $schema */
        $schema = $schemaClosure();
        if ($schema->hasTable('boudicacode_activity_queue')) {
            return null;
        }
        $t = $schema->createTable('boudicacode_activity_queue');
        $t->addColumn('id', Types::BIGINT, ['autoincrement' => true, 'notnull' => true, 'unsigned' => true]);
        $t->addColumn('payload', Types::TEXT, ['notnull' => true]);
        $t->addColumn('created_at', Types::BIGINT, ['notnull' => true, 'default' => 0]);
        $t->setPrimaryKey(['id']);
        return $schema;
    }
}
