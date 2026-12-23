-- Retour arrière de 20261221100000_pharmacie_anomalie_operation_ecartee (opération du poste mise de côté).
-- PostgreSQL ne retire pas une valeur d'enum : le type TypeAnomalie est recréé avec ses 18 valeurs d'avant.
-- Refusé tant qu'une anomalie OPERATION_ECARTEE existe (traitez-les d'abord ou supprimez-les
-- explicitement, une anomalie n'est jamais effacée en silence). Aucune autre donnée n'est perdue.
-- À appliquer avant le retour des migrations précédentes, puis redéployer le code précédent.
-- Procédure complète : prisma/retours-arriere/README.md.
BEGIN;

DO $$
DECLARE
  nombre integer;
BEGIN
  SELECT count(*) INTO nombre FROM "Anomalie" WHERE "type"::text = 'OPERATION_ECARTEE';
  IF nombre > 0 THEN
    RAISE EXCEPTION 'Retour arrière refusé : % anomalie(s) OPERATION_ECARTEE existent. Supprimez-les d''abord.', nombre;
  END IF;
END
$$;

ALTER TYPE "TypeAnomalie" RENAME TO "TypeAnomalie_ancien";

CREATE TYPE "TypeAnomalie" AS ENUM ('STOCK_NEGATIF', 'ECART_INVENTAIRE', 'CONDITIONNEMENT_CONCURRENT', 'REMONTEE_APRES_CLOTURE', 'ECART_CAISSE', 'FOND_NON_COMPTE', 'PLAGE_EPUISEE', 'PRIX_DIVERGENT', 'ORDONNANCE_NON_CONFIRMEE', 'VENTE_UNITE_INTERDITE', 'PRODUIT_ARCHIVE', 'EVENEMENT_REJETE', 'SEQUENCE_MANQUANTE', 'RECEPTION_COEFFICIENT_DIFFERENT', 'FICHE_MODIFIEE_ENTRETEMPS', 'THEORIQUE_DIVERGENT', 'CREDIT_TROP_PERCU', 'IMPORT_DIFFERE_PARTIEL');

ALTER TABLE "Anomalie" ALTER COLUMN "type" TYPE "TypeAnomalie" USING ("type"::text::"TypeAnomalie");

DROP TYPE "TypeAnomalie_ancien";

COMMIT;
