-- Poste desktop, opération bloquée à l'envoi : type d'anomalie OPERATION_ECARTEE.
-- Migration additive : une valeur ajoutée à l'enum TypeAnomalie, après IMPORT_DIFFERE_PARTIEL. Aucune anomalie existante ne change.
-- Prisma n'applique pas un fichier en transaction (D456) : BEGIN et COMMIT explicites.
-- La valeur n'est utilisée par aucune instruction de cette transaction.
-- Retour arrière : prisma/retours-arriere/20261221100000_pharmacie_anomalie_operation_ecartee.down.sql.
BEGIN;

-- AlterEnum
ALTER TYPE "TypeAnomalie" ADD VALUE IF NOT EXISTS 'OPERATION_ECARTEE' AFTER 'IMPORT_DIFFERE_PARTIEL';

COMMIT;
