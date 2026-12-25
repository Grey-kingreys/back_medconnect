# Retours arrière des migrations

Ce dossier contient un fichier `<nom de la migration>.down.sql` par migration de la
tranche pharmacie. Il défait la migration du même nom.

## Procédure

1. Appliquer le fichier : `npx prisma db execute --file prisma/retours-arriere/<nom>.down.sql`.
2. Marquer la migration comme annulée : `npx prisma migrate resolve --rolled-back <nom>`.
3. Redéployer la version de code précédente.

## Ordre

Défaire de la plus récente à la plus ancienne : M19 (`20261225100000_pharmacie_conversion_fiche_qualifiee`, remet la fonction du trigger `lot_stock_proteger` qui n'autorise un lot non technique que de 1 vers 2 ou plus), puis M18 (`20261221100000_pharmacie_anomalie_operation_ecartee`, recrée l'enum `TypeAnomalie` sans `OPERATION_ECARTEE` ; refusé tant qu'une anomalie de ce type existe), puis M17 (`20261119100000_pharmacie_t2_anomalie_import_differe_partiel`, recrée l'enum `TypeAnomalie` sans `IMPORT_DIFFERE_PARTIEL` ; refusé tant qu'une anomalie de ce type existe), puis M16 (`20261118100000_pharmacie_t2_anomalie_credit_trop_percu`, recrée l'enum `TypeAnomalie` sans `CREDIT_TROP_PERCU` ; refusé tant qu'une anomalie de ce type existe), puis M15 (`20261117100000_pharmacie_t2_anomalie_theorique_divergent`, recrée l'enum `TypeAnomalie` sans `THEORIQUE_DIVERGENT` ; refusé tant qu'une anomalie de ce type existe), puis M14 (`20261116100000_pharmacie_t2_anomalie_fiche_modifiee_entretemps`, recrée l'enum `TypeAnomalie` sans `FICHE_MODIFIEE_ENTRETEMPS` ; refusé tant qu'une anomalie de ce type existe), puis M13 (`20261115100000_pharmacie_t2_anomalie_reception_coefficient`, recrée l'enum `TypeAnomalie` sans `RECEPTION_COEFFICIENT_DIFFERENT` ; refusé tant qu'une anomalie de ce type existe), puis M12 (`20261114100000_pharmacie_t2_qualification_lots_reception`, remet la fonction du trigger `lot_stock_proteger` qui refuse la conversion des lots de réception), puis M11 (`20261113100000_pharmacie_t2_cahier_credit`, supprime les tables ClientCredit, RemboursementCredit et EcheanceCredit, la colonne `clientCreditId` de `Vente`, le mode de paiement CREDIT et les permissions `credit:read` et `credit:write` ; refusé tant qu'une vente à crédit existe ; clients, remboursements et dates limites perdus), puis M10 (`20261112100000_pharmacie_t2_telephone_prescripteur`, supprime la colonne `telephonePrescripteur` de `Vente`, numéros perdus), puis M9 (`20261110100000_pharmacie_t1_facture_fournisseur`, supprime les colonnes de facture fournisseur de `Reception` et `LotStock`, valeurs perdues), puis M8 (`20261104100000_pharmacie_t1_pharmacien_reception`,
retire `reception:write` des rôles « Pharmacien » des pharmacies), puis M7 (`20261103100000_pharmacie_t1_unite_plaquette`,
refusé tant qu'une fiche utilise `PLAQUETTE`), puis M6 (`20261026140000_pharmacie_t1_ventes_pieces`),
puis M5 (`20261026130000_pharmacie_t1_caisse`, refusé tant que M6 est en place), puis M4, M3, M2,
M1. Chaque fichier liste en tête ce qu'il perd.

## Vérification

Chaque fichier est testé par le harnais (`npm run test:db`) : migration en haut, retour
arrière en bas, migration en haut de nouveau, sur une base chargée de données au format
d'avant la tranche.

Voir `docs/plans/runs/2026-10-25-pharmacie-t1/PLAN.md`, section 2.
