import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import type { Prisma } from 'generated/prisma/client';
import { isISO8601 } from 'class-validator';
import { PrismaService } from 'src/common/services/prisma.service';
import { PermissionsService } from 'src/common/rbac/permissions.service';
import {
  AccesPharmacieService,
  type AccesPharmacie,
} from '../acces-pharmacie.service';
import {
  estJourCloture,
  jourDeRattachement,
  verrouillerJourneesPartage,
} from '../caisse/journee';
import { formaterGnf } from '../caisse/bilan-caisse';
import {
  MESSAGE_POSTE_INCONNU,
  SessionsCaisseService,
  type EntreeComptage,
  type SessionChargee,
} from '../caisse/sessions-caisse.service';
import { CODE_ESPECES } from '../domaine/caisse';
import { reliquatLot } from '../domaine/quantites';
import { jourValide } from '../domaine/reception';
import { estPerime } from '../domaine/selection-lots';
import { ecrirePieceVente } from '../ecriture-vente';
import { jourConakry, jourLisible } from '../jour-metier';
import type { Reponse } from '../points-de-vente.service';
import {
  dateVersJour,
  jourVersDate,
  lireLotsCandidats,
} from '../stock/lecture-stock';
import { MouvementsStockService } from '../stock/mouvements-stock.service';
import {
  InventairesService,
  type InventaireEcrit,
} from '../inventaires/inventaires.service';
import {
  entreeDepuisDto,
  ReceptionsService,
} from '../receptions/receptions.service';
import {
  allouerLignes,
  formaterNumeroTicket,
  preparerPaiements,
  type LigneAAllouer,
} from '../vente-regles';
import {
  CorpsComptageSaisiDto,
  CorpsMouvementCaisseDto,
  CorpsSessionFermeeDto,
  CorpsSessionOuverteDto,
  CorpsVenteDto,
  CorpsSortieStockDto,
  CorpsFournisseurCreeDto,
  CorpsReceptionEnregistreeDto,
  CorpsInventaireEnregistreDto,
  CorpsImportStockFichierDto,
  TAILLE_MAX_FICHIER_DIFFERE,
  CorpsAnomalieTraiteeDto,
  CorpsCorrectionQuantiteDto,
  CorpsFicheCreeeDto,
  CorpsFicheModifieeDto,
  CorpsOperationEcarteeDto,
  CorpsClientCreditCreeDto,
  CorpsClientCreditModifieDto,
  CorpsRemboursementCreditDto,
  CorpsDateLimiteModifieeDto,
  TYPES_EVENEMENT,
  type RecevoirEvenementsDto,
} from '../dto/synchro.dto';
import {
  anomaliesApplication,
  ARenvoyerSynchro,
  calculerLigneRejeu,
  codeRejetDepuisHttp,
  permissionsRequisesPourType,
  permissionsSuffisantes,
  contientNul,
  corpsIllisible,
  corpsStockable,
  echecPassager,
  empreinteEvenement,
  horodatageBorne,
  MESSAGES_REJET,
  messageSynthese,
  numeroHorsPlage,
  numeroSecours as formaterNumeroSecours,
  RejetSynchro,
  resumeEvenement,
  SEUIL_ECHECS_IMPREVUS,
  verifierCoherenceVente,
  type CodeARenvoyer,
  type StatutResultat,
} from './rejeu-regles';
import {
  correctionDejaFaite,
  ecrireCorrectionQuantite,
  ecrireSortieStock,
  ficheDeLaPharmacie,
  motifDeSortieOuRefus,
} from '../stock/operations-stock';
import { validerCorps } from './valider-corps';
import {
  appliquerFicheCreee,
  appliquerFicheModifiee,
  corpsAvecFichesDuServeur,
  LIBELLES_CHAMP_FICHE,
  type ResultatFicheModifiee,
} from './fiches-rejeu';
import { CODE_CREDIT, estVenteACredit } from '../credit/credit-regles';
import { lireEtatsCredit } from '../credit/credit.service';
import { PERMISSIONS } from '../../common/rbac/permissions.constants';
import { PharmacieService } from '../pharmacie.service';
import type { FichierImport } from '../dto/pharmacie.dto';

const OPTIONS_TRANSACTION = { maxWait: 5_000, timeout: 15_000 };
const DELAI_SAUT_MS = 24 * 60 * 60 * 1000;

export interface ResultatEvenement {
  evenementId: string;
  sequence: number;
  statut: StatutResultat;
  code?: string;
  message?: string;
  champs?: string[];
  differe?: true;
  horsOrdre?: true;
  importe?: ResultatImportSynchro;
  anomalies?: { type: string; id: string }[];
  piece?: {
    type:
      | 'SESSION'
      | 'COMPTAGE'
      | 'MOUVEMENT_CAISSE'
      | 'VENTE'
      | 'REGULARISATION'
      | 'SORTIE_STOCK'
      | 'CORRECTION_QUANTITE'
      | 'FOURNISSEUR'
      | 'INVENTAIRE'
      | 'IMPORT_STOCK'
      | 'RECEPTION'
      | 'FICHE'
      | 'ANOMALIE'
      | 'CLIENT_CREDIT'
      | 'REMBOURSEMENT_CREDIT'
      | 'ECHEANCE_CREDIT';
    id: string;
    numero?: string;
  };
}

export interface ReponseSynchro {
  resultats: ResultatEvenement[];
  sequenceAppliquee: number;
  enAttente: number;
}

/** Événement tel que reçu du poste : seuls l'identifiant et la séquence sont garantis. */
export interface EvenementBrut {
  evenementId: string;
  sequence: number;
  type?: unknown;
  horodatageLocal?: unknown;
  utilisateurId?: unknown;
  corps?: unknown;
}

interface UtilisateurCharge {
  id: string;
  nom: string;
  prenom: string;
  structureId: string | null;
}

export interface ContexteRejeu {
  structure: { id: string; nom: string; adminId: string | null };
  poste: {
    id: string;
    code: string;
    libelle: string;
    pointDeVenteId: string;
    ordre: number;
  };
  ip?: string;
  /** Vrai dès qu'un événement a répondu A_RENVOYER pendant l'appel. */
  aRenvoyer: boolean;
  /** Échecs imprévus consécutifs de l'événement qui bloque le poste, gardés dans `dernierEtat` (D664). */
  echecImprevu: EchecImprevu | null;
  chargerUtilisateur(id: string): Promise<UtilisateurCharge | null>;
  /** Permissions effectives de l'utilisateur (rôle, filtrées selon le type de structure), lues à la demande. */
  chargerPermissions(id: string): Promise<string[]>;
}

interface EchecImprevu {
  evenementId: string;
  nombre: number;
}

/** Résultat d'un import Excel mis de côté hors ligne : lignes et raisons, jamais un coût. */
export type ResultatImportSynchro = {
  mode: 'livraison' | 'inventaire';
  nomFichier: string;
  totalLignes: number;
  importees: number;
  rejetees: number;
  receptionId: string | null;
  inventaireId: string | null;
  lignesRejetees: { ligne: number; nom: string; raison: string }[];
};

/** Nombre maximal de lignes rejetées gardées dans le résultat (poids de la photographie). */
export const LIGNES_REJETEES_IMPORT_MAX = 50;

interface ResultatApplication {
  code?: string;
  /** Import Excel mis de côté : lignes importées et rejetées. */
  importe?: ResultatImportSynchro;
  /** Opération déjà faite : le statut rendu est DEJA_APPLIQUE (l'événement est stocké APPLIQUE). */
  dejaApplique?: true;
  piece?: ResultatEvenement['piece'];
  anomalies?: { type: string; id: string }[];
}

type Tx = Prisma.TransactionClient;

function chaineLisible(valeur: unknown, max: number): string | null {
  return typeof valeur === 'string' &&
    valeur.length > 0 &&
    valeur.length <= max &&
    !valeur.includes('\u0000')
    ? valeur
    : null;
}

function lireEchecImprevu(etat: unknown): EchecImprevu | null {
  if (etat === null || typeof etat !== 'object') return null;
  const echec = (etat as Record<string, unknown>).echecImprevu;
  if (echec === null || typeof echec !== 'object') return null;
  const { evenementId, nombre } = echec as Record<string, unknown>;
  return typeof evenementId === 'string' && typeof nombre === 'number'
    ? { evenementId, nombre }
    : null;
}

function dateLisible(valeur: unknown): Date | null {
  if (typeof valeur !== 'string' || !isISO8601(valeur, { strict: true })) {
    return null;
  }
  const date = new Date(valeur);
  return Number.isNaN(date.getTime()) ? null : date;
}

@Injectable()
export class SynchroService {
  private readonly logger = new Logger(SynchroService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly accesPharmacie: AccesPharmacieService,
    // Sert au rejeu des ventes (PB18c).
    private readonly mouvementsStock: MouvementsStockService,
    private readonly sessionsCaisse: SessionsCaisseService,
    // Droits au rejeu des types d'événements qui exigent une permission ; sans service, ces types sont refusés.
    @Optional() private readonly permissions?: PermissionsService,
    // Sert au rejeu des fournisseurs et des réceptions faits hors ligne ; sans service, ces types sont rejetés.
    @Optional() private readonly receptions?: ReceptionsService,
    // Sert au rejeu des inventaires faits hors ligne ; sans service, ce type est rejeté.
    @Optional() private readonly inventaires?: InventairesService,
    // Sert au rejeu des imports Excel mis de côté hors ligne ; sans service, ce type est rejeté.
    @Optional() private readonly pharmacie?: PharmacieService,
  ) {}

  // ------------------------------------------------------------------ route

  async recevoir(
    structureId: string,
    userId: string,
    dto: RecevoirEvenementsDto,
    ip?: string,
  ): Promise<Reponse<ReponseSynchro>> {
    const { structure } = await this.accesPharmacie.verifier(
      structureId,
      userId,
    );
    const poste = await this.prisma.poste.findFirst({
      where: { id: dto.posteId, pointDeVente: { structureId } },
      include: { pointDeVente: { select: { ordre: true } } },
    });
    if (!poste || poste.type !== 'DESKTOP') {
      throw new ConflictException({
        message: MESSAGE_POSTE_INCONNU,
        code: 'POSTE_INCONNU',
      });
    }

    const utilisateurs = new Map<string, UtilisateurCharge | null>();
    const droits = new Map<string, string[]>();
    const identifiants = [
      ...new Set(
        dto.evenements
          .map((e) => chaineLisible(e.utilisateurId, 64))
          .filter((id): id is string => id !== null),
      ),
    ];
    if (identifiants.length > 0) {
      const trouves = await this.prisma.user.findMany({
        where: { id: { in: identifiants } },
        select: { id: true, nom: true, prenom: true, structureId: true },
      });
      for (const id of identifiants) {
        utilisateurs.set(id, trouves.find((u) => u.id === id) ?? null);
      }
    }
    const ctx: ContexteRejeu = {
      structure: {
        id: structure.id,
        nom: structure.nom,
        adminId: structure.adminId,
      },
      poste: {
        id: poste.id,
        code: poste.code,
        libelle: poste.libelle,
        pointDeVenteId: poste.pointDeVenteId,
        ordre: poste.pointDeVente.ordre,
      },
      ip,
      aRenvoyer: false,
      echecImprevu: lireEchecImprevu(poste.dernierEtat),
      chargerUtilisateur: async (id) => {
        if (!utilisateurs.has(id)) {
          utilisateurs.set(
            id,
            await this.prisma.user.findUnique({
              where: { id },
              select: { id: true, nom: true, prenom: true, structureId: true },
            }),
          );
        }
        return utilisateurs.get(id) ?? null;
      },
      chargerPermissions: async (id) => {
        if (!droits.has(id)) {
          droits.set(
            id,
            this.permissions
              ? await this.permissions.getUserPermissions(id)
              : [],
          );
        }
        return droits.get(id) ?? [];
      },
    };

    const ordonnes = dto.evenements
      .map((e, position) => ({ e, position }))
      .sort((a, b) => a.e.sequence - b.e.sequence || a.position - b.position)
      .map(({ e }) => e);

    const resultats: ResultatEvenement[] = [];
    for (const e of ordonnes) {
      if (ctx.aRenvoyer) {
        resultats.push(this.aRenvoyer(e, 'SERVICE_INDISPONIBLE'));
        continue;
      }
      const resultat = await this.traiterUn(
        ctx,
        e,
        empreinteEvenement({
          sequence: e.sequence,
          type: e.type,
          horodatageLocal: e.horodatageLocal,
          utilisateurId: e.utilisateurId,
          corps: e.corps,
        }),
        false,
      );
      resultats.push(resultat);
      if (
        (resultat.statut === 'APPLIQUE' ||
          resultat.statut === 'DEJA_APPLIQUE' ||
          resultat.statut === 'REJETE') &&
        !resultat.horsOrdre
      ) {
        resultats.push(...(await this.drainer(ctx)));
      }
    }
    if (!ctx.aRenvoyer && (await this.sauterTrouAncien(ctx))) {
      resultats.push(...(await this.drainer(ctx)));
    }

    const enAttente = await this.prisma.evenementSynchro.count({
      where: { posteId: poste.id, statut: 'EN_ATTENTE' },
    });
    const apres = await this.prisma.poste.findUniqueOrThrow({
      where: { id: poste.id },
      select: { derniereSequenceAppliquee: true },
    });
    await this.prisma.poste.update({
      where: { id: poste.id },
      data: {
        dernierContactLe: new Date(),
        dernierEtat: {
          fileVide: dto.etat.fileVide && enAttente === 0 && !ctx.aRenvoyer,
          fileVideDeclaree: dto.etat.fileVide,
          sessionOuverte: dto.etat.sessionOuverte,
          versionApp: dto.etat.versionApp,
          enAttente,
          // Tout traité sans A_RENVOYER : l'événement en échec est passé, compteur oublié.
          ...(ctx.aRenvoyer && ctx.echecImprevu
            ? { echecImprevu: { ...ctx.echecImprevu } }
            : {}),
        },
      },
    });
    return {
      data: {
        resultats,
        sequenceAppliquee: apres.derniereSequenceAppliquee,
        enAttente,
      },
      message: messageSynthese(resultats),
      success: true,
    };
  }

  // ------------------------------------------------------- un événement

  private aRenvoyer(e: EvenementBrut, code: CodeARenvoyer): ResultatEvenement {
    return {
      evenementId: e.evenementId,
      sequence: e.sequence,
      statut: 'A_RENVOYER',
      code,
      message: MESSAGES_REJET[code],
    };
  }

  private echec(ctx: ContexteRejeu, e: EvenementBrut, erreur: unknown) {
    // Jamais le corps de l'événement ni le message de l'erreur (il peut citer des valeurs).
    this.logger.warn(
      `synchro.evenement_echec posteId=${ctx.poste.id} sequence=${e.sequence} evenementId=${e.evenementId} erreur=${erreur instanceof Error ? erreur.name : 'inconnue'}`,
    );
    ctx.aRenvoyer = true;
    return this.aRenvoyer(e, 'SERVICE_INDISPONIBLE');
  }

  private async traiterUn(
    ctx: ContexteRejeu,
    e: EvenementBrut,
    empreinte: string,
    differe: boolean,
  ): Promise<ResultatEvenement> {
    try {
      return await this.prisma.$transaction(
        (tx) => this.traiterDansTransaction(tx, ctx, e, empreinte, differe),
        OPTIONS_TRANSACTION,
      );
    } catch (erreur) {
      let rejet: RejetSynchro;
      if (erreur instanceof RejetSynchro) {
        rejet = erreur;
      } else if (erreur instanceof ARenvoyerSynchro) {
        ctx.aRenvoyer = true;
        return this.aRenvoyer(e, erreur.code);
      } else if (erreur instanceof HttpException) {
        const reponse = erreur.getResponse();
        const code =
          typeof reponse === 'object'
            ? (reponse as { code?: string }).code
            : undefined;
        rejet = new RejetSynchro(codeRejetDepuisHttp(code));
      } else {
        return this.echecImprevu(ctx, e, empreinte, erreur, differe);
      }
      try {
        return await this.enregistrerRejet(ctx, e, empreinte, rejet, differe);
      } catch (erreurRejet) {
        return this.echecImprevu(ctx, e, empreinte, erreurRejet, differe);
      }
    }
  }

  /**
   * Erreur imprévue : rien d'écrit, A_RENVOYER (D640). Si elle revient sur le même
   * événement (panne passagère de la base exclue), l'événement est mis de côté au
   * SEUIL_ECHECS_IMPREVUS-ième essai et la séquence avance : un poste n'est jamais
   * bloqué à vie (D664).
   */
  private async echecImprevu(
    ctx: ContexteRejeu,
    e: EvenementBrut,
    empreinte: string,
    erreur: unknown,
    differe: boolean,
  ): Promise<ResultatEvenement> {
    if (echecPassager(erreur)) return this.echec(ctx, e, erreur);
    const nombre =
      (ctx.echecImprevu?.evenementId === e.evenementId
        ? ctx.echecImprevu.nombre
        : 0) + 1;
    ctx.echecImprevu = { evenementId: e.evenementId, nombre };
    if (nombre < SEUIL_ECHECS_IMPREVUS) return this.echec(ctx, e, erreur);
    this.logger.warn(
      `synchro.evenement_mis_de_cote posteId=${ctx.poste.id} sequence=${e.sequence} evenementId=${e.evenementId} essais=${nombre} erreur=${erreur instanceof Error ? erreur.name : 'inconnue'}`,
    );
    try {
      const resultat = await this.enregistrerRejet(
        ctx,
        e,
        empreinte,
        new RejetSynchro('EVENEMENT_INAPPLICABLE'),
        differe,
      );
      ctx.echecImprevu = null;
      return resultat;
    } catch (erreurRejet) {
      return this.echec(ctx, e, erreurRejet);
    }
  }

  private async verrouillerPoste(tx: Tx, posteId: string): Promise<number> {
    const lignes = await tx.$queryRaw<
      { derniereSequenceAppliquee: number }[]
    >`SELECT "derniereSequenceAppliquee" FROM "Poste" WHERE "id" = ${posteId} FOR UPDATE`;
    return lignes[0].derniereSequenceAppliquee;
  }

  private versResultat(ligne: {
    evenementId: string;
    sequence: number;
    statut: string;
    resultat: Prisma.JsonValue | null;
  }): ResultatEvenement {
    const reste = { ...((ligne.resultat ?? {}) as Record<string, unknown>) };
    delete reste.statut;
    return {
      ...(reste as Partial<ResultatEvenement>),
      evenementId: ligne.evenementId,
      sequence: ligne.sequence,
      statut: ligne.statut === 'APPLIQUE' ? 'DEJA_APPLIQUE' : 'REJETE',
    };
  }

  private champsLigne(ctx: ContexteRejeu, e: EvenementBrut, empreinte: string) {
    return {
      evenementId: e.evenementId,
      posteId: ctx.poste.id,
      sequence: e.sequence,
      type: chaineLisible(e.type, 40) ?? '',
      utilisateurId: chaineLisible(e.utilisateurId, 64),
      horodatageLocal: dateLisible(e.horodatageLocal),
      corps: corpsStockable(e.corps) as Prisma.InputJsonValue,
      empreinte,
    };
  }

  private async traiterDansTransaction(
    tx: Tx,
    ctx: ContexteRejeu,
    e: EvenementBrut,
    empreinte: string,
    differe: boolean,
  ): Promise<ResultatEvenement> {
    await verrouillerJourneesPartage(tx, ctx.structure.id);
    const derniere = await this.verrouillerPoste(tx, ctx.poste.id);

    const connu = await tx.evenementSynchro.findUnique({
      where: { evenementId: e.evenementId },
    });
    let stocke: { id: string } | null = null;
    if (connu) {
      if (connu.posteId !== ctx.poste.id || connu.empreinte !== empreinte) {
        throw new RejetSynchro('EVENEMENT_MODIFIE', { stocker: false });
      }
      if (connu.statut !== 'EN_ATTENTE') return this.versResultat(connu);
      if (connu.sequence !== derniere + 1) {
        return {
          evenementId: e.evenementId,
          sequence: e.sequence,
          statut: 'EN_ATTENTE',
        };
      }
      stocke = connu;
    } else {
      const autre = await tx.evenementSynchro.findUnique({
        where: {
          posteId_sequence: { posteId: ctx.poste.id, sequence: e.sequence },
        },
        select: { id: true },
      });
      if (autre) {
        throw new RejetSynchro('SEQUENCE_DEJA_UTILISEE', { stocker: false });
      }
      if (e.sequence > derniere + 1) {
        await tx.evenementSynchro.create({
          data: {
            ...this.champsLigne(ctx, e, empreinte),
            statut: 'EN_ATTENTE',
          },
        });
        return {
          evenementId: e.evenementId,
          sequence: e.sequence,
          statut: 'EN_ATTENTE',
        };
      }
    }

    const horsOrdre = !stocke && e.sequence <= derniere;
    const application = await this.appliquer(tx, ctx, e);
    const { dejaApplique, ...applicationRendue } = application;
    const resultat = {
      statut: 'APPLIQUE',
      ...applicationRendue,
      ...(horsOrdre ? { horsOrdre: true } : {}),
    } as Prisma.InputJsonObject;
    if (stocke) {
      await tx.evenementSynchro.update({
        where: { id: stocke.id },
        data: { statut: 'APPLIQUE', resultat },
      });
    } else {
      await tx.evenementSynchro.create({
        data: {
          ...this.champsLigne(ctx, e, empreinte),
          statut: 'APPLIQUE',
          resultat,
        },
      });
    }
    if (!horsOrdre) {
      await tx.poste.update({
        where: { id: ctx.poste.id },
        data: { derniereSequenceAppliquee: e.sequence },
      });
    }
    return {
      ...applicationRendue,
      evenementId: e.evenementId,
      sequence: e.sequence,
      statut: dejaApplique ? 'DEJA_APPLIQUE' : 'APPLIQUE',
      ...(differe ? { differe: true as const } : {}),
      ...(horsOrdre ? { horsOrdre: true as const } : {}),
    };
  }

  // ------------------------------------------------------------------ rejet

  private async enregistrerRejet(
    ctx: ContexteRejeu,
    e: EvenementBrut,
    empreinte: string,
    rejetInitial: RejetSynchro,
    differe: boolean,
  ): Promise<ResultatEvenement> {
    return this.prisma.$transaction(async (tx) => {
      await verrouillerJourneesPartage(tx, ctx.structure.id);
      const derniere = await this.verrouillerPoste(tx, ctx.poste.id);
      let rejet = rejetInitial;
      const stocker = rejet.options.stocker !== false;

      const connu = await tx.evenementSynchro.findUnique({
        where: { evenementId: e.evenementId },
      });
      // Traité entre-temps par un envoi concurrent : on rend son résultat.
      if (stocker && connu && connu.statut !== 'EN_ATTENTE') {
        return this.versResultat(connu);
      }
      if (stocker) {
        const autre = await tx.evenementSynchro.findUnique({
          where: {
            posteId_sequence: { posteId: ctx.poste.id, sequence: e.sequence },
          },
          select: { evenementId: true },
        });
        if (autre && autre.evenementId !== e.evenementId) {
          rejet = new RejetSynchro('SEQUENCE_DEJA_UTILISEE', {
            stocker: false,
          });
        }
      }

      const message = MESSAGES_REJET[rejet.code];
      const champs = rejet.options.champs;
      const detailsBase = {
        evenementId: e.evenementId,
        sequence: e.sequence,
        type: chaineLisible(e.type, 40),
        code: rejet.code,
        message,
        ...(champs ? { champs } : {}),
        posteCode: ctx.poste.code,
        utilisateurId: chaineLisible(e.utilisateurId, 64),
        horodatageLocal: dateLisible(e.horodatageLocal)?.toISOString() ?? null,
        resume: resumeEvenement(e.type, e.corps),
      };

      if (rejet.options.stocker === false) {
        const existante = await tx.anomalie.findFirst({
          where: {
            pointDeVenteId: ctx.poste.pointDeVenteId,
            type: 'EVENEMENT_REJETE',
            pieceType: 'Poste',
            pieceId: ctx.poste.id,
            details: { path: ['evenementId'], equals: e.evenementId },
          },
          select: { id: true },
        });
        const anomalieId =
          existante?.id ??
          (
            await this.creerAnomalie(
              tx,
              ctx,
              'EVENEMENT_REJETE',
              'Poste',
              ctx.poste.id,
              detailsBase,
            )
          ).id;
        return {
          evenementId: e.evenementId,
          sequence: e.sequence,
          statut: 'REJETE',
          code: rejet.code,
          message,
          anomalies: [{ type: 'EVENEMENT_REJETE', id: anomalieId }],
          ...(differe ? { differe: true as const } : {}),
        };
      }

      const ligneId = connu?.id ?? randomUUID();
      const anomalie = await this.creerAnomalie(
        tx,
        ctx,
        'EVENEMENT_REJETE',
        'EvenementSynchro',
        ligneId,
        detailsBase,
      );
      const anomalies = [{ type: 'EVENEMENT_REJETE', id: anomalie.id }];
      const resultat = {
        statut: 'REJETE',
        code: rejet.code,
        message,
        ...(champs ? { champs } : {}),
        anomalies,
      } as Prisma.InputJsonObject;
      if (connu) {
        await tx.evenementSynchro.update({
          where: { id: connu.id },
          data: { statut: 'REJETE', resultat },
        });
      } else {
        await tx.evenementSynchro.create({
          data: {
            id: ligneId,
            ...this.champsLigne(ctx, e, empreinte),
            statut: 'REJETE',
            resultat,
          },
        });
      }
      if (e.sequence === derniere + 1) {
        await tx.poste.update({
          where: { id: ctx.poste.id },
          data: { derniereSequenceAppliquee: e.sequence },
        });
      }
      return {
        evenementId: e.evenementId,
        sequence: e.sequence,
        statut: 'REJETE',
        code: rejet.code,
        message,
        ...(champs ? { champs } : {}),
        anomalies,
        ...(differe ? { differe: true as const } : {}),
      };
    }, OPTIONS_TRANSACTION);
  }

  private async creerAnomalie(
    tx: Tx,
    ctx: ContexteRejeu,
    type:
      | 'EVENEMENT_REJETE'
      | 'SEQUENCE_MANQUANTE'
      | 'ECART_CAISSE'
      | 'REMONTEE_APRES_CLOTURE'
      | 'PRIX_DIVERGENT'
      | 'VENTE_UNITE_INTERDITE'
      | 'ORDONNANCE_NON_CONFIRMEE'
      | 'PRODUIT_ARCHIVE'
      | 'CONDITIONNEMENT_CONCURRENT'
      | 'PLAGE_EPUISEE'
      | 'STOCK_NEGATIF'
      | 'RECEPTION_COEFFICIENT_DIFFERENT'
      | 'FICHE_MODIFIEE_ENTRETEMPS'
      | 'THEORIQUE_DIVERGENT'
      | 'CREDIT_TROP_PERCU'
      | 'IMPORT_DIFFERE_PARTIEL'
      | 'OPERATION_ECARTEE',
    pieceType: string,
    pieceId: string,
    details: Prisma.InputJsonObject,
    attribueeAId: string | null = ctx.structure.adminId,
  ): Promise<{ type: string; id: string }> {
    const creee = await tx.anomalie.create({
      data: {
        pointDeVenteId: ctx.poste.pointDeVenteId,
        type,
        attribueeAId,
        pieceType,
        pieceId,
        details,
      },
      select: { id: true },
    });
    return { type, id: creee.id };
  }

  // ------------------------------------------------------------- application

  private async appliquer(
    tx: Tx,
    ctx: ContexteRejeu,
    e: EvenementBrut,
  ): Promise<ResultatApplication> {
    // Caractère NUL (refusé par PostgreSQL) : sûrement illisible, mis de côté avant
    // toute écriture, jamais renvoyé à l'infini (D664).
    const illisibles: string[] = (
      ['type', 'horodatageLocal', 'utilisateurId'] as const
    ).filter((champ) => contientNul(e[champ]));
    if (corpsIllisible(e.corps)) illisibles.push('corps');
    if (illisibles.length > 0) {
      throw new RejetSynchro('EVENEMENT_INVALIDE', { champs: illisibles });
    }

    const champsEnveloppe: string[] = [];
    const type = (TYPES_EVENEMENT as readonly unknown[]).includes(e.type)
      ? (e.type as (typeof TYPES_EVENEMENT)[number])
      : null;
    if (type === null) champsEnveloppe.push('type');
    const local = dateLisible(e.horodatageLocal);
    if (local === null) champsEnveloppe.push('horodatageLocal');
    const utilisateurId = chaineLisible(e.utilisateurId, 64);
    if (utilisateurId === null) champsEnveloppe.push('utilisateurId');
    if (type === null || local === null || utilisateurId === null) {
      throw new RejetSynchro('EVENEMENT_INVALIDE', {
        champs: champsEnveloppe,
      });
    }

    const utilisateur = await ctx.chargerUtilisateur(utilisateurId);
    if (
      !utilisateur ||
      (utilisateur.structureId !== ctx.structure.id &&
        ctx.structure.adminId !== utilisateur.id)
    ) {
      throw new RejetSynchro('UTILISATEUR_NON_AUTORISE');
    }
    // Droit propre au type d'événement, évalué à l'heure du rejeu : un droit retiré pendant la coupure rejette l'opération.
    const requises = permissionsRequisesPourType(type);
    if (
      requises.length > 0 &&
      !permissionsSuffisantes(
        requises,
        await ctx.chargerPermissions(utilisateur.id),
      )
    ) {
      throw new RejetSynchro('PERMISSION_INSUFFISANTE');
    }
    const borne = horodatageBorne(local, new Date());
    // Une fiche créée sur le poste sous un autre identifiant que celle du serveur y est retrouvée par son alias.
    e = {
      ...e,
      corps: await corpsAvecFichesDuServeur(
        tx,
        ctx.structure.id,
        type,
        e.corps,
      ),
    };

    switch (type) {
      case 'VENTE': {
        const corps = await this.corpsValide(CorpsVenteDto, e.corps);
        return this.appliquerVente(
          tx,
          ctx,
          e,
          corps,
          utilisateur,
          local,
          borne,
        );
      }
      case 'SORTIE_STOCK': {
        const corps = await this.corpsValide(CorpsSortieStockDto, e.corps);
        return this.appliquerSortieStock(tx, ctx, e, corps, utilisateur, local);
      }
      case 'CORRECTION_QUANTITE': {
        const corps = await this.corpsValide(
          CorpsCorrectionQuantiteDto,
          e.corps,
        );
        return this.appliquerCorrection(tx, ctx, e, corps, utilisateur, local);
      }
      case 'FOURNISSEUR_CREE': {
        const corps = await this.corpsValide(CorpsFournisseurCreeDto, e.corps);
        return this.appliquerFournisseur(tx, ctx, corps, utilisateur);
      }
      case 'RECEPTION_ENREGISTREE': {
        const corps = await this.corpsValide(
          CorpsReceptionEnregistreeDto,
          e.corps,
        );
        return this.appliquerReception(tx, ctx, corps, utilisateur, local);
      }
      case 'INVENTAIRE_ENREGISTRE': {
        const corps = await this.corpsValide(
          CorpsInventaireEnregistreDto,
          e.corps,
        );
        return this.appliquerInventaire(tx, ctx, corps, utilisateur, local);
      }
      case 'IMPORT_STOCK_FICHIER': {
        const corps = await this.corpsValide(
          CorpsImportStockFichierDto,
          e.corps,
        );
        return this.appliquerImportStock(tx, ctx, corps, utilisateur, local);
      }
      case 'OPERATION_ECARTEE': {
        const corps = await this.corpsValide(CorpsOperationEcarteeDto, e.corps);
        return this.appliquerOperationEcartee(
          tx,
          ctx,
          corps,
          utilisateur,
          local,
        );
      }
      case 'FICHE_MODIFIEE': {
        const corps = await this.corpsValide(CorpsFicheModifieeDto, e.corps);
        return this.appliquerFicheModifiee(tx, ctx, corps, utilisateur, local);
      }
      case 'FICHE_CREEE': {
        const corps = await this.corpsValide(CorpsFicheCreeeDto, e.corps);
        return this.appliquerFicheCreee(tx, ctx, corps, utilisateur);
      }
      case 'ANOMALIE_TRAITEE': {
        const corps = await this.corpsValide(CorpsAnomalieTraiteeDto, e.corps);
        return this.appliquerAnomalieTraitee(
          tx,
          ctx,
          corps,
          utilisateur,
          local,
        );
      }
      case 'CLIENT_CREDIT_CREE': {
        const corps = await this.corpsValide(CorpsClientCreditCreeDto, e.corps);
        return this.appliquerClientCreditCree(tx, ctx, corps, utilisateur);
      }
      case 'CLIENT_CREDIT_MODIFIE': {
        const corps = await this.corpsValide(
          CorpsClientCreditModifieDto,
          e.corps,
        );
        return this.appliquerClientCreditModifie(tx, ctx, corps, utilisateur);
      }
      case 'REMBOURSEMENT_CREDIT': {
        const corps = await this.corpsValide(
          CorpsRemboursementCreditDto,
          e.corps,
        );
        return this.appliquerRemboursementCredit(
          tx,
          ctx,
          corps,
          utilisateur,
          local,
          borne,
        );
      }
      case 'DATE_LIMITE_MODIFIEE': {
        const corps = await this.corpsValide(
          CorpsDateLimiteModifieeDto,
          e.corps,
        );
        return this.appliquerDateLimite(tx, ctx, corps, utilisateur);
      }
      case 'SESSION_OUVERTE': {
        const corps = await this.corpsValide(CorpsSessionOuverteDto, e.corps);
        return this.ouvrirSession(tx, ctx, e, corps, utilisateur, local, borne);
      }
      case 'COMPTAGE_SAISI': {
        const corps = await this.corpsValide(CorpsComptageSaisiDto, e.corps);
        const s = await this.sessionDuPoste(tx, ctx, corps.sessionId);
        if (s.statut !== 'OUVERTE') throw new RejetSynchro('SESSION_FERMEE');
        // Un jour clôturé n'empêche pas le comptage de la caisse d'origine (D625 point 5).
        const { comptage } = await this.sessionsCaisse.enregistrerComptage(
          tx,
          s,
          corps.moment,
          {
            id: corps.comptageId,
            coupures: corps.coupures,
            montantEspeces: corps.montantEspeces,
            releves: corps.releves,
          },
          utilisateur.id,
          local,
        );
        return { piece: { type: 'COMPTAGE', id: comptage.id } };
      }
      case 'MOUVEMENT_CAISSE': {
        const corps = await this.corpsValide(CorpsMouvementCaisseDto, e.corps);
        return this.enregistrerMouvement(tx, ctx, corps, utilisateur.id, local);
      }
      case 'SESSION_FERMEE': {
        const corps = await this.corpsValide(CorpsSessionFermeeDto, e.corps);
        const s = await this.sessionDuPoste(tx, ctx, corps.sessionId);
        if (s.statut !== 'OUVERTE') {
          return {
            piece: { type: 'SESSION', id: s.id },
            code: 'SESSION_DEJA_FERMEE',
          };
        }
        const anomalies = await this.fermerParRejeu(tx, ctx, s, {
          comptageFermeture: corps.comptageFermeture
            ? {
                id: corps.comptageFermeture.comptageId,
                coupures: corps.comptageFermeture.coupures,
                montantEspeces: corps.comptageFermeture.montantEspeces,
                releves: corps.comptageFermeture.releves,
              }
            : undefined,
          commentaire: corps.commentaire,
          horodatageLocal: local,
          evenementFermetureId: e.evenementId,
          auteurId: utilisateur.id,
        });
        return { piece: { type: 'SESSION', id: s.id }, anomalies };
      }
    }
  }

  // ------------------------------------------------- stock hors ligne (sortie, correction)

  /** Anomalie STOCK_NEGATIF d'une opération de stock dont une part n'a pas de lot (jamais de refus, Q2). */
  private async anomalieStockSansLot(
    tx: Tx,
    ctx: ContexteRejeu,
    pieceType: 'SORTIE_MANUELLE' | 'CORRECTION',
    pieceId: string,
    stockId: string,
    nom: string,
    quantiteProvisoire: number,
    soldeProduit: number | null,
    utilisateur: UtilisateurCharge,
    local: Date,
  ) {
    const auteur = `${utilisateur.prenom} ${utilisateur.nom}`.trim();
    // Aucune réception ne rattache ces unités (seules les ventes sont rattachées) : seul un inventaire remet le stock juste.
    const fait =
      pieceType === 'SORTIE_MANUELLE'
        ? 'Cette sortie faite hors ligne dépasse'
        : 'Cette correction faite hors ligne dépasse';
    const verbe = pieceType === 'SORTIE_MANUELLE' ? 'sorties' : 'retirées';
    return this.creerAnomalie(tx, ctx, 'STOCK_NEGATIF', pieceType, pieceId, {
      stockId,
      nom,
      quantiteProvisoire,
      soldeProduit: soldeProduit ?? 0,
      posteCode: ctx.poste.code,
      utilisateurId: utilisateur.id,
      utilisateurNom: auteur,
      jourMetier: jourConakry(local),
      message: `${nom} : ${fait} le stock restant du lot (poste ${ctx.poste.code}, ${auteur}) : ${quantiteProvisoire} unité(s) sont ${verbe} sans lot. Faites un inventaire de ce médicament pour remettre le stock à la bonne quantité.`,
    });
  }

  private async appliquerSortieStock(
    tx: Tx,
    ctx: ContexteRejeu,
    e: EvenementBrut,
    corps: CorpsSortieStockDto,
    utilisateur: UtilisateurCharge,
    local: Date,
  ): Promise<ResultatApplication> {
    const { motif, raison } = motifDeSortieOuRefus(
      corps.raison,
      corps.commentaire,
    );
    const ecrit = await ecrireSortieStock(this.mouvementsStock, tx, {
      structureId: ctx.structure.id,
      pointDeVenteId: ctx.poste.pointDeVenteId,
      auteurId: utilisateur.id,
      idSortie: corps.id,
      stockId: corps.stockId,
      lotId: corps.lotId,
      unite: corps.unite,
      quantite: corps.quantite,
      motif,
      raison,
      tolerant: true,
      horodatageLocal: local,
      posteId: ctx.poste.id,
      sequencePoste: e.sequence,
      ip: ctx.ip,
    });
    const piece = { type: 'SORTIE_STOCK' as const, id: corps.id };
    if (!ecrit.cree) return { piece, code: 'SORTIE_DEJA_ENREGISTREE' };
    const anomalies: { type: string; id: string }[] = [];
    if (ecrit.partieProvisoire > 0) {
      anomalies.push(
        await this.anomalieStockSansLot(
          tx,
          ctx,
          'SORTIE_MANUELLE',
          corps.id,
          corps.stockId,
          ecrit.nom ?? 'Médicament',
          ecrit.partieProvisoire,
          ecrit.soldeProduit,
          utilisateur,
          local,
        ),
      );
    }
    return { piece, ...(anomalies.length > 0 ? { anomalies } : {}) };
  }

  private async appliquerCorrection(
    tx: Tx,
    ctx: ContexteRejeu,
    e: EvenementBrut,
    corps: CorpsCorrectionQuantiteDto,
    utilisateur: UtilisateurCharge,
    local: Date,
  ): Promise<ResultatApplication> {
    const motif = corps.motif?.trim() ?? '';
    if (motif.length < 3) throw new RejetSynchro('MOTIF_REQUIS');
    const fiche = await ficheDeLaPharmacie(tx, ctx.structure.id, corps.stockId);
    await this.mouvementsStock.verrouillerFiches(tx, [corps.stockId]);
    const piece = { type: 'CORRECTION_QUANTITE' as const, id: corps.id };
    if (await correctionDejaFaite(tx, corps.id, ctx.poste.pointDeVenteId)) {
      return { piece, code: 'CORRECTION_DEJA_ENREGISTREE' };
    }
    const ecrit = await ecrireCorrectionQuantite(this.mouvementsStock, tx, {
      pointDeVenteId: ctx.poste.pointDeVenteId,
      auteurId: utilisateur.id,
      stockId: corps.stockId,
      lotId: corps.lotId,
      variation: corps.variation,
      motif,
      notes: corps.notes,
      id: corps.id,
      tolerant: true,
      horodatageLocal: local,
      posteId: ctx.poste.id,
      sequencePoste: e.sequence,
    });
    const anomalies: { type: string; id: string }[] = [];
    if (ecrit.partieProvisoire > 0) {
      anomalies.push(
        await this.anomalieStockSansLot(
          tx,
          ctx,
          'CORRECTION',
          corps.id,
          corps.stockId,
          fiche.nom,
          ecrit.partieProvisoire,
          ecrit.soldeProduit,
          utilisateur,
          local,
        ),
      );
    }
    return { piece, ...(anomalies.length > 0 ? { anomalies } : {}) };
  }

  // ------------------------------------------------- réception hors ligne (fournisseur, réception)

  private serviceReceptions(): ReceptionsService {
    // Sans service de réception, l'événement est rejeté proprement (type non pris en charge par ce serveur).
    if (!this.receptions) throw new RejetSynchro('EVENEMENT_INVALIDE');
    return this.receptions;
  }

  private async appliquerFournisseur(
    tx: Tx,
    ctx: ContexteRejeu,
    corps: CorpsFournisseurCreeDto,
    utilisateur: UtilisateurCharge,
  ): Promise<ResultatApplication> {
    const f = await this.serviceReceptions().creerFournisseurRejeu(
      tx,
      ctx.structure.id,
      utilisateur.id,
      corps,
      { ip: ctx.ip ?? null, posteId: ctx.poste.id },
    );
    // L'identifiant retenu par le serveur est rendu dans la pièce : égal à celui du poste, sauf nom déjà pris.
    return {
      piece: { type: 'FOURNISSEUR', id: f.id },
      ...(f.cree
        ? {}
        : {
            code: f.reutilise
              ? 'FOURNISSEUR_EXISTANT_REUTILISE'
              : 'FOURNISSEUR_DEJA_ENREGISTRE',
          }),
      ...(f.cree || f.reutilise ? {} : { dejaApplique: true as const }),
    };
  }

  private async appliquerReception(
    tx: Tx,
    ctx: ContexteRejeu,
    corps: CorpsReceptionEnregistreeDto,
    utilisateur: UtilisateurCharge,
    local: Date,
  ): Promise<ResultatApplication> {
    const service = this.serviceReceptions();
    const piece = { type: 'RECEPTION' as const, id: corps.id };
    if (corps.dateFacture && !jourValide(corps.dateFacture)) {
      throw new RejetSynchro('EVENEMENT_INVALIDE', { champs: ['dateFacture'] });
    }
    const idsLots = corps.lignes.map((l) => l.lotId);
    if (new Set(idsLots).size !== idsLots.length) {
      throw new RejetSynchro('LOT_EN_DOUBLE');
    }
    // Un fournisseur du poste devenu inconnu ne bloque pas la réception : la marchandise est là.
    let fournisseurId: string | null = null;
    let fournisseurPerdu = false;
    if (corps.fournisseurId) {
      fournisseurId = await service.fournisseurDuPoste(
        tx,
        ctx.structure.id,
        corps.fournisseurId,
      );
      fournisseurPerdu = fournisseurId === null;
    }
    const entree = entreeDepuisDto(corps);
    entree.fournisseurId = fournisseurId;
    entree.recueLe = corps.recueLe ? new Date(corps.recueLe) : local;
    entree.rejeu = {
      posteId: ctx.poste.id,
      horodatageLocal: local,
      lotIds: corps.lignes.map((l) => l.lotId),
      coefficientsLocaux: corps.lignes.map((l) => l.coefficientLocal),
    };
    const acces = {
      structure: ctx.structure,
      user: utilisateur,
    } as unknown as AccesPharmacie;
    const ecrite = await service.enregistrerDansTransaction(
      tx,
      acces,
      entree,
      ctx.ip ?? null,
    );
    if (!ecrite.cree) return { piece, code: 'RECEPTION_DEJA_ENREGISTREE' };
    const anomalies: { type: string; id: string }[] = [];
    const auteur = `${utilisateur.prenom} ${utilisateur.nom}`.trim();
    for (const ecart of ecrite.ecartsCoefficient ?? []) {
      anomalies.push(
        await this.creerAnomalie(
          tx,
          ctx,
          'RECEPTION_COEFFICIENT_DIFFERENT',
          'RECEPTION',
          corps.id,
          {
            stockId: ecart.stockId,
            nom: ecart.nom,
            coefficientLocal: ecart.coefficientLocal,
            coefficientServeur: ecart.coefficientServeur,
            quantiteUm: ecart.quantiteUm,
            posteCode: ctx.poste.code,
            utilisateurId: utilisateur.id,
            utilisateurNom: auteur,
            jourMetier: jourConakry(local),
            message: `${ecart.nom} : la réception faite hors ligne (poste ${ctx.poste.code}, ${auteur}) comptait ${ecart.coefficientLocal} unité(s) par boîte, la fiche en compte maintenant ${ecart.coefficientServeur}. Les ${ecart.quantiteUm} unité(s) reçues ont été ajoutées au stock telles que le poste les a comptées : vérifiez la fiche et, au besoin, faites un inventaire de ce médicament.`,
          },
        ),
      );
    }
    return {
      piece,
      ...(fournisseurPerdu ? { code: 'FOURNISSEUR_INCONNU_IGNORE' } : {}),
      ...(anomalies.length > 0 ? { anomalies } : {}),
    };
  }

  // ------------------------------------------------- inventaire hors ligne

  private async appliquerInventaire(
    tx: Tx,
    ctx: ContexteRejeu,
    corps: CorpsInventaireEnregistreDto,
    utilisateur: UtilisateurCharge,
    local: Date,
  ): Promise<ResultatApplication> {
    // Sans service d'inventaire, l'événement est rejeté proprement (type non pris en charge par ce serveur).
    if (!this.inventaires) throw new RejetSynchro('EVENEMENT_INVALIDE');
    const piece = { type: 'INVENTAIRE' as const, id: corps.id };
    const lignes = corps.lignes.map((l) => {
      if (
        l.nouveauLot?.dateExpiration &&
        !jourValide(l.nouveauLot.dateExpiration)
      ) {
        throw new RejetSynchro('EVENEMENT_INVALIDE', {
          champs: ['dateExpiration'],
        });
      }
      if ((l.lotId === undefined) === (l.nouveauLot === undefined)) {
        throw new RejetSynchro('EVENEMENT_INVALIDE', { champs: ['lotId'] });
      }
      return {
        stockId: l.stockId,
        lotId: l.lotId ?? null,
        numeroLot: l.nouveauLot?.numeroLot?.trim()
          ? l.nouveauLot.numeroLot.trim()
          : null,
        dateExpiration: l.nouveauLot?.dateExpiration ?? null,
        sansPeremption: l.nouveauLot?.sansPeremption ?? false,
        quantiteComptee: l.quantiteComptee,
        nombreBoites: null,
        unitesEnPlus: null,
        ...(l.nouveauLot ? { nouveauLotId: l.nouveauLot.id } : {}),
      };
    });
    const acces = {
      structure: ctx.structure,
      user: utilisateur,
    } as unknown as AccesPharmacie;
    // Le comptage fait foi : écart contre le théorique du serveur, jamais de refus parce qu'un lot a bougé (Q5).
    const ecrit: InventaireEcrit =
      await this.inventaires.enregistrerDansTransaction(
        tx,
        acces,
        {
          id: corps.id,
          commentaire: corps.commentaire?.trim()
            ? corps.commentaire.trim()
            : null,
          lignes,
        },
        ctx.ip ?? null,
        { rejeterLignes: true },
      );
    if (ecrit.refusees.length > 0) {
      // Rien n'est gardé (la transaction est annulée) : le poste est informé du premier motif.
      const code = ecrit.refusees[0].code;
      throw new RejetSynchro(
        code === 'LOT_INCONNU_VIDE' ? 'EVENEMENT_INVALIDE' : code,
      );
    }
    if (!ecrit.cree) return { piece, code: 'INVENTAIRE_DEJA_ENREGISTRE' };

    const anomalies: { type: string; id: string }[] = ecrit.anomalies.map(
      (a) => ({ type: 'ECART_INVENTAIRE', id: a.id }),
    );
    // Un autre mouvement a eu lieu depuis le comptage : le stock du lot est tout de même ce qui a été compté.
    const divergents = ecrit.lignes
      .map((l) => ({
        ligne: l,
        local: corps.lignes[l.index].theoriqueLocal,
      }))
      .filter((x) => Math.max(0, x.ligne.quantiteTheorique) !== x.local);
    const auteur = `${utilisateur.prenom} ${utilisateur.nom}`.trim();
    const parFiche = new Map<string, typeof divergents>();
    for (const d of divergents) {
      const liste = parFiche.get(d.ligne.stockId) ?? [];
      liste.push(d);
      parFiche.set(d.ligne.stockId, liste);
    }
    const noms = new Map(
      (
        await tx.stockMedicament.findMany({
          where: { id: { in: [...parFiche.keys()] } },
          select: { id: true, medicament: { select: { nom: true } } },
        })
      ).map((f) => [f.id, f.medicament.nom]),
    );
    for (const stockId of [...parFiche.keys()].sort()) {
      const liste = parFiche.get(stockId) ?? [];
      const nom = noms.get(stockId) ?? '';
      anomalies.push(
        await this.creerAnomalie(
          tx,
          ctx,
          'THEORIQUE_DIVERGENT',
          'INVENTAIRE',
          corps.id,
          {
            stockId,
            nom,
            lignes: liste.map((d) => ({
              lotId: d.ligne.lotId,
              theoriquePoste: d.local,
              theoriqueServeur: Math.max(0, d.ligne.quantiteTheorique),
              quantiteComptee: d.ligne.quantiteComptee,
            })),
            posteCode: ctx.poste.code,
            utilisateurId: utilisateur.id,
            utilisateurNom: auteur,
            jourMetier: jourConakry(local),
            message: `${nom} : le stock de ce médicament a bougé ailleurs entre le comptage fait hors ligne (poste ${ctx.poste.code}, ${auteur}) et sa remontée. Le stock est maintenant exactement la quantité comptée : vérifiez qu'aucune vente ou sortie faite entre-temps n'est perdue.`,
          },
        ),
      );
    }
    return { piece, ...(anomalies.length > 0 ? { anomalies } : {}) };
  }

  // ------------------------------------------------- import Excel mis de côté hors ligne

  private async appliquerImportStock(
    tx: Tx,
    ctx: ContexteRejeu,
    corps: CorpsImportStockFichierDto,
    utilisateur: UtilisateurCharge,
    local: Date,
  ): Promise<ResultatApplication> {
    // Sans service de stock, l'événement est rejeté proprement (type non pris en charge par ce serveur).
    if (!this.pharmacie) throw new RejetSynchro('EVENEMENT_INVALIDE');
    const piece = { type: 'IMPORT_STOCK' as const, id: corps.id };

    // Droit propre au mode, comme la route en ligne : reception:write (livraison) ou inventaire:write (inventaire)
    const droitMode =
      corps.mode === 'livraison'
        ? PERMISSIONS.RECEPTION_WRITE
        : PERMISSIONS.INVENTAIRE_WRITE;
    if (
      !permissionsSuffisantes(
        [droitMode],
        await ctx.chargerPermissions(utilisateur.id),
      )
    ) {
      throw new RejetSynchro('PERMISSION_INSUFFISANTE');
    }

    // Idempotence par identifiant : la réception ou l'inventaire du même identifiant existe déjà
    const dejaFait =
      corps.mode === 'livraison'
        ? await tx.reception.findUnique({
            where: { id: corps.id },
            select: { id: true },
          })
        : await tx.inventaire.findUnique({
            where: { id: corps.id },
            select: { id: true },
          });
    if (dejaFait) return { piece, code: 'IMPORT_DEJA_ENREGISTRE' };

    // Le contenu doit être du base64 valide, dans la taille qui passe par la synchro
    const contenu = corps.contenuBase64;
    if (contenu.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(contenu)) {
      throw new RejetSynchro('FICHIER_INVALIDE');
    }
    const buffer = Buffer.from(contenu, 'base64');
    if (buffer.length === 0 || buffer.length > TAILLE_MAX_FICHIER_DIFFERE) {
      throw new RejetSynchro('FICHIER_INVALIDE');
    }
    const fichier: FichierImport = {
      buffer,
      size: buffer.length,
      mimetype:
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      originalname: /\.xlsx$/i.test(corps.nomFichier)
        ? corps.nomFichier
        : `${corps.nomFichier}.xlsx`,
    };
    const acces = {
      structure: ctx.structure,
      user: utilisateur,
    } as unknown as AccesPharmacie;

    // Même code que l'import en ligne : un fichier illisible ou hors modèle (400) est rejeté en bloc
    let ecrit: Awaited<ReturnType<PharmacieService['importerStockRejeu']>>;
    try {
      ecrit = await this.pharmacie.importerStockRejeu(
        tx,
        acces,
        fichier,
        corps.mode,
        corps.id,
      );
    } catch (erreur) {
      if (erreur instanceof BadRequestException) {
        throw new RejetSynchro('FICHIER_INVALIDE');
      }
      throw erreur;
    }

    const data = ecrit.data as {
      totalLignes: number;
      importees: number;
      receptionId: string | null;
      inventaireId: string | null;
      lignes: { ligne: number; nom: string; statut: string; raison?: string }[];
    };
    const lignesRejetees = data.lignes
      .filter((l) => l.statut === 'rejetee')
      .map((l) => ({ ligne: l.ligne, nom: l.nom, raison: l.raison ?? '' }));
    const importe: ResultatImportSynchro = {
      mode: corps.mode,
      nomFichier: corps.nomFichier.slice(0, 120),
      totalLignes: data.totalLignes,
      importees: data.importees,
      rejetees: data.totalLignes - data.importees,
      receptionId: data.receptionId,
      inventaireId: data.inventaireId,
      lignesRejetees: lignesRejetees.slice(0, LIGNES_REJETEES_IMPORT_MAX),
    };
    const resultat: ResultatApplication = { piece, importe };
    if (importe.rejetees > 0) {
      const auteur = `${utilisateur.prenom} ${utilisateur.nom}`.trim();
      const anomalie = await this.creerAnomalie(
        tx,
        ctx,
        'IMPORT_DIFFERE_PARTIEL',
        'IMPORT_STOCK',
        corps.id,
        {
          mode: corps.mode,
          nomFichier: importe.nomFichier,
          totalLignes: importe.totalLignes,
          importees: importe.importees,
          rejetees: importe.rejetees,
          lignesRejetees: importe.lignesRejetees,
          receptionId: importe.receptionId,
          inventaireId: importe.inventaireId,
          posteCode: ctx.poste.code,
          utilisateurId: utilisateur.id,
          utilisateurNom: auteur,
          jourMetier: jourConakry(local),
          message: `Le fichier « ${importe.nomFichier} » mis de côté hors ligne (poste ${ctx.poste.code}, ${auteur}) a été importé : ${importe.importees} ligne(s) importée(s) sur ${importe.totalLignes}, ${importe.rejetees} refusée(s). Corrigez les lignes refusées dans le fichier, puis importez-les de nouveau.`,
        },
      );
      resultat.anomalies = [
        { type: 'IMPORT_DIFFERE_PARTIEL', id: anomalie.id },
      ];
    }
    return resultat;
  }

  // ------------------------------------------------- opération mise de côté par le titulaire du poste

  /**
   * Remplace, à la même séquence, une opération que le serveur ne pouvait pas lire : aucune écriture de stock
   * ni de caisse, une anomalie pour le titulaire. L'idempotence vient de l'identifiant de l'événement.
   */
  private async appliquerOperationEcartee(
    tx: Tx,
    ctx: ContexteRejeu,
    corps: CorpsOperationEcarteeDto,
    utilisateur: UtilisateurCharge,
    local: Date,
  ): Promise<ResultatApplication> {
    const auteur = `${utilisateur.prenom} ${utilisateur.nom}`.trim();
    const anomalie = await this.creerAnomalie(
      tx,
      ctx,
      'OPERATION_ECARTEE',
      'Poste',
      ctx.poste.id,
      {
        evenementIdEcarte: corps.evenementIdEcarte,
        typeEcarte: corps.typeEcarte,
        motif: corps.motif,
        ...(corps.resume ? { resume: corps.resume } : {}),
        posteCode: ctx.poste.code,
        utilisateurId: utilisateur.id,
        utilisateurNom: auteur,
        jourMetier: jourConakry(local),
        message: `Une opération du poste ${ctx.poste.code} (${corps.typeEcarte}) ne pouvait pas être lue par le serveur. ${auteur} l'a mise de côté : elle reste enregistrée sur le poste et n'a pas été prise en compte ici. Vérifiez-la avec le titulaire du poste.`,
      },
    );
    return {
      piece: { type: 'ANOMALIE', id: anomalie.id },
      anomalies: [anomalie],
    };
  }

  // ------------------------------------------------- fiches hors ligne (modification, création)

  private async appliquerFicheModifiee(
    tx: Tx,
    ctx: ContexteRejeu,
    corps: CorpsFicheModifieeDto,
    utilisateur: UtilisateurCharge,
    local: Date,
  ): Promise<ResultatApplication> {
    const resultat: ResultatFicheModifiee = await appliquerFicheModifiee(tx, {
      structureId: ctx.structure.id,
      auteurId: utilisateur.id,
      posteId: ctx.poste.id,
      ip: ctx.ip ?? null,
      corps,
    });
    const piece = { type: 'FICHE' as const, id: corps.stockId };
    if (resultat.conflits.length === 0) return { piece };
    const auteur = `${utilisateur.prenom} ${utilisateur.nom}`.trim();
    const montrer = (champ: string, v: string | number | null) =>
      champ === 'notes'
        ? ''
        : v === null
          ? ' (aucune valeur)'
          : ` (${String(v)})`;
    const phrases = resultat.conflits.map(
      (c) =>
        `${LIBELLES_CHAMP_FICHE[c.champ]}${montrer(c.champ, c.valeurServeur)} a été changé ailleurs entre-temps et n'a pas été modifié`,
    );
    const anomalie = await this.creerAnomalie(
      tx,
      ctx,
      'FICHE_MODIFIEE_ENTRETEMPS',
      'FICHE',
      corps.stockId,
      {
        stockId: corps.stockId,
        nom: resultat.nom,
        champs: resultat.conflits.map((c) =>
          c.champ === 'notes'
            ? { champ: c.champ }
            : {
                champ: c.champ,
                avantPoste: c.avantPoste,
                valeurServeur: c.valeurServeur,
                valeurVoulue: c.valeurVoulue,
              },
        ),
        appliques: resultat.appliques,
        posteCode: ctx.poste.code,
        utilisateurId: utilisateur.id,
        utilisateurNom: auteur,
        jourMetier: jourConakry(local),
        message: `${resultat.nom} : la fiche modifiée hors ligne (poste ${ctx.poste.code}, ${auteur}) a changé ailleurs entre-temps : ${phrases.join(' ; ')}. Vérifiez la fiche et refaites la modification si elle est toujours voulue.`,
      },
    );
    return { piece, anomalies: [anomalie] };
  }

  private async appliquerFicheCreee(
    tx: Tx,
    ctx: ContexteRejeu,
    corps: CorpsFicheCreeeDto,
    utilisateur: UtilisateurCharge,
  ): Promise<ResultatApplication> {
    const f = await appliquerFicheCreee(tx, {
      structureId: ctx.structure.id,
      auteurId: utilisateur.id,
      posteId: ctx.poste.id,
      ip: ctx.ip ?? null,
      corps,
    });
    // L'identifiant retenu est rendu dans la pièce : celui du poste, sauf fiche déjà existante (alias).
    return {
      piece: { type: 'FICHE', id: f.id },
      ...(f.reutilisee ? { code: 'FICHE_EXISTANTE_REUTILISEE' } : {}),
      ...(f.dejaApplique ? { dejaApplique: true as const } : {}),
    };
  }

  private async appliquerAnomalieTraitee(
    tx: Tx,
    ctx: ContexteRejeu,
    corps: CorpsAnomalieTraiteeDto,
    utilisateur: UtilisateurCharge,
    local: Date,
  ): Promise<ResultatApplication> {
    const commentaire = corps.commentaire?.trim() ?? '';
    if (commentaire.length < 3) throw new RejetSynchro('MOTIF_REQUIS');
    const anomalie = await tx.anomalie.findFirst({
      where: {
        id: corps.anomalieId,
        pointDeVente: { structureId: ctx.structure.id },
      },
      select: { id: true, type: true, statut: true },
    });
    if (!anomalie) throw new RejetSynchro('ANOMALIE_INCONNUE');
    const piece = { type: 'ANOMALIE' as const, id: anomalie.id };
    if (anomalie.statut === 'TRAITEE') {
      return { piece, code: 'ANOMALIE_DEJA_TRAITEE', dejaApplique: true };
    }
    const maj = await tx.anomalie.updateMany({
      where: { id: anomalie.id, statut: 'OUVERTE' },
      data: {
        statut: 'TRAITEE',
        traiteeLe: local,
        traiteeParId: utilisateur.id,
        commentaireTraitement: commentaire,
      },
    });
    if (maj.count !== 1) {
      return { piece, code: 'ANOMALIE_DEJA_TRAITEE', dejaApplique: true };
    }
    await tx.auditLog.create({
      data: {
        userId: utilisateur.id,
        action: 'update',
        entityType: 'Anomalie',
        entityId: anomalie.id,
        ip: ctx.ip ?? null,
        metadata: {
          type: anomalie.type,
          avant: { statut: 'OUVERTE' },
          apres: { statut: 'TRAITEE' },
          posteId: ctx.poste.id,
        },
      },
    });
    return { piece };
  }

  private async corpsValide<T extends object>(
    classe: new () => T,
    corps: unknown,
  ): Promise<T> {
    const verdict = await validerCorps(classe, corps);
    if (!verdict.ok) {
      throw new RejetSynchro('EVENEMENT_INVALIDE', { champs: verdict.champs });
    }
    return verdict.valeur;
  }

  private async sessionDuPoste(
    tx: Tx,
    ctx: ContexteRejeu,
    sessionId: string,
  ): Promise<SessionChargee> {
    const session = await tx.sessionCaisse.findUnique({
      where: { id: sessionId },
      select: { id: true, posteId: true },
    });
    if (!session || session.posteId !== ctx.poste.id) {
      throw new RejetSynchro('SESSION_INCONNUE');
    }
    return this.sessionsCaisse.verrouillerSession(tx, session.id);
  }

  // ------------------------------------------------------ gestionnaire vente

  /** Vente faite sur le poste : le serveur réalloue les lots selon son état, jamais de refus de fond (D651 à D658). */
  private async appliquerVente(
    tx: Tx,
    ctx: ContexteRejeu,
    e: EvenementBrut,
    corps: CorpsVenteDto,
    utilisateur: UtilisateurCharge,
    local: Date,
    borne: Date,
  ): Promise<ResultatApplication> {
    const structureId = ctx.structure.id;
    const pointDeVenteId = ctx.poste.pointDeVenteId;
    const s = await this.sessionDuPoste(tx, ctx, corps.sessionId);
    // Caisse fermée ou d'un jour clôturé : régularisation sur la journée en cours,
    // la journée clôturée ne bouge pas (D659).
    const jourCaisse = dateVersJour(s.jourMetier);
    const clos = await estJourCloture(tx, pointDeVenteId, jourCaisse);
    const regularisation = s.statut !== 'OUVERTE' || clos;
    let jourMetier = s.jourMetier;
    let jourMetierOrigine: Date | null = null;
    let jourRattachement = jourCaisse;
    if (regularisation) {
      // Sous le verrou de journée partagé pris en tête de transaction (D613).
      jourRattachement = (
        await jourDeRattachement(tx, pointDeVenteId, new Date())
      ).jour;
      jourMetier = jourVersDate(jourRattachement);
      jourMetierOrigine = s.jourMetier;
    }
    const existante = await tx.vente.findUnique({
      where: { id: corps.venteId },
      select: { id: true },
    });
    if (existante) throw new RejetSynchro('IDENTIFIANT_DEJA_UTILISE');

    // Vente à crédit : client du cahier (existant ou créé par le poste), date limite, droit credit:write.
    const credit = await this.preparerCreditRejeu(tx, ctx, corps, utilisateur);

    const coherence = verifierCoherenceVente(corps);
    if (!coherence.ok) {
      throw new RejetSynchro('EVENEMENT_INVALIDE', {
        champs: coherence.champs,
      });
    }
    const prepares = preparerPaiements(
      corps.total,
      corps.paiements.map((p) => ({
        mode: p.mode,
        montant: p.montant,
        reference: p.reference,
        montantRecu: p.montantRecu,
      })),
      await tx.modePaiement.findMany(),
    );
    if (!prepares.ok) {
      throw new RejetSynchro('EVENEMENT_INVALIDE', { champs: ['paiements'] });
    }

    const ids = [...new Set(corps.lignes.map((l) => l.stockId))];
    await this.mouvementsStock.verrouillerFiches(tx, ids);
    // Lues après les verrous : le coefficient est à jour (D560).
    const fiches = await tx.stockMedicament.findMany({
      where: { id: { in: ids }, structureId },
      include: {
        medicament: {
          select: { id: true, nom: true, ordonnanceRequise: true },
        },
      },
    });
    const parId = new Map(fiches.map((f) => [f.id, f]));
    if (ids.some((id) => !parId.has(id))) {
      throw new RejetSynchro('STOCK_INTROUVABLE');
    }

    const jourVente = jourConakry(borne);
    const lotsParFiche = await lireLotsCandidats(tx, pointDeVenteId, ids);
    const lignes = corps.lignes.map((l) => {
      const fiche = parId.get(l.stockId)!;
      const calcul = calculerLigneRejeu({
        unite: l.unite,
        nombre: l.nombre,
        prixTicket: l.prixUnitaire,
        coefficientBoite: fiche.coefficientBoite,
      });
      // Sortie manuelle gardée seulement si le lot a encore du stock au serveur.
      const sortieManuelle =
        l.sortieManuelle &&
        (lotsParFiche.get(l.stockId) ?? []).some(
          (c) => c.id === l.sortieManuelle?.lotId,
        )
          ? { lotId: l.sortieManuelle.lotId, motif: l.sortieManuelle.motif }
          : null;
      return { l, fiche, calcul, sortieManuelle };
    });

    // Deux postes ont chacun entamé une boîte : seul le serveur le voit (D654).
    const concurrents: { stockId: string; nom: string }[] = [];
    for (const { l, fiche } of lignes) {
      if (l.unite !== 'UNITE' || l.ouvertureConditionnement !== true) continue;
      if (concurrents.some((c) => c.stockId === fiche.id)) continue;
      const entame = (lotsParFiche.get(fiche.id) ?? []).some(
        (c) =>
          !estPerime(c.dateExpiration, jourVente) &&
          reliquatLot(c.solde, c.coefficientReception) > 0,
      );
      if (entame) {
        concurrents.push({ stockId: fiche.id, nom: fiche.medicament.nom });
      }
    }

    const aAllouer: LigneAAllouer[] = lignes.map((c, index) => ({
      index,
      stockMedicamentId: c.fiche.id,
      unite: c.calcul.uniteAffichee,
      quantiteUm: c.calcul.quantiteUm,
      sortieManuelle: c.sortieManuelle,
    }));
    const allouees = allouerLignes(jourVente, aAllouer, lotsParFiche);

    // Numéro (D655) : jamais de refus, la base reste sans doublon.
    const { ordre, code: posteCode } = ctx.poste;
    let numero: string;
    let numeroTicket: number | null = null;
    let secours = false;
    let horsPlage: { numeroImprime: string } | null = null;
    const horsPlageDe = (numeroImprime: string) => {
      horsPlage = { numeroImprime };
      return numeroHorsPlage(ordre, posteCode, e.sequence);
    };
    if (corps.numeroTicket !== undefined) {
      const n = corps.numeroTicket;
      const plage = await tx.plageTicket.findFirst({
        where: { posteId: ctx.poste.id, debut: { lte: n }, fin: { gte: n } },
        select: { id: true },
      });
      const prise = await tx.vente.findFirst({
        where: { pointDeVenteId, numeroTicket: n },
        select: { id: true },
      });
      if (plage && !prise) {
        numero = formaterNumeroTicket(ordre, n);
        numeroTicket = n;
      } else {
        numero = horsPlageDe(formaterNumeroTicket(ordre, n));
      }
    } else {
      const secoursNumero = formaterNumeroSecours(
        ordre,
        posteCode,
        corps.numeroSecours as number,
      );
      const pris = await tx.vente.findFirst({
        where: { structureId, numero: secoursNumero },
        select: { id: true },
      });
      if (pris) {
        numero = horsPlageDe(secoursNumero);
      } else {
        numero = secoursNumero;
        secours = true;
      }
    }

    const nomVendeur = `${utilisateur.prenom} ${utilisateur.nom}`.trim();
    const ecrit = await ecrirePieceVente(tx, this.mouvementsStock, {
      id: corps.venteId,
      structureId,
      adminId: ctx.structure.adminId,
      pointDeVenteId,
      posteId: ctx.poste.id,
      posteCode,
      sessionId: s.id,
      typePiece: regularisation ? 'REGULARISATION' : 'VENTE',
      provisoireAutorise: true,
      numero,
      numeroTicket,
      jourMetier,
      jourMetierOrigine,
      vendeur: { id: utilisateur.id, nom: nomVendeur },
      clientNom: corps.clientNom || credit?.nomComplet || null,
      clientTelephone: corps.clientTelephone || credit?.telephone || null,
      clientCreditId: credit?.clientCreditId ?? null,
      ordonnanceVerifiee: corps.ordonnanceVerifiee,
      telephonePrescripteur: corps.telephonePrescripteur ?? null,
      total: corps.total,
      cleIdempotence: null,
      horodatageLocal: local,
      sequencePoste: e.sequence,
      lignes: lignes.map((c, index) => ({
        fiche: {
          id: c.fiche.id,
          medicamentId: c.fiche.medicamentId,
          nom: c.fiche.medicament.nom,
        },
        calcul: c.calcul,
        allocation: allouees[index],
        detailsAnomalie: {
          origine: 'SYNCHRO',
          quantiteProvisoireLocale: c.l.quantiteProvisoireLocale ?? 0,
          perimesDisponibles: allouees[index].lotsPerimesDisponibles.length,
          evenementId: e.evenementId,
        },
        anomalieMemeSansProvisoire: (c.l.quantiteProvisoireLocale ?? 0) > 0,
      })),
      paiements: prepares.paiements,
      evenementIdMouvement: (i, lotId) =>
        `synchro:${e.evenementId}:${i}:${lotId ?? 'provisoire'}`,
    });

    // Date limite de la prise à crédit (la vente est immuable : la date vit à part).
    if (credit?.dateLimite) {
      await tx.echeanceCredit.create({
        data: {
          venteId: corps.venteId,
          dateLimite: jourVersDate(credit.dateLimite),
        },
      });
    }

    // Anomalies d'application, au titulaire : la vente est toujours appliquée (D653).
    const anomalies: { type: string; id: string }[] = [...ecrit.anomalies];
    const jour = dateVersJour(jourMetier);
    const causes = anomaliesApplication(
      lignes.map((c) => ({
        fiche: {
          id: c.fiche.id,
          nom: c.fiche.medicament.nom,
          prixUnitaire: c.fiche.prixUnitaire,
          prixUnite: c.fiche.prixUnite,
          deconditionnable: c.fiche.deconditionnable,
          ordonnanceRequise: c.fiche.medicament.ordonnanceRequise,
          archive: c.fiche.archiveLe !== null,
        },
        unite: c.l.unite,
        prixTicket: c.l.prixUnitaire,
      })),
      corps.ordonnanceVerifiee,
    );
    const detailsVente = (
      lignesEnCause: Prisma.InputJsonValue,
      message: string,
    ): Prisma.InputJsonObject => ({
      numero,
      posteCode,
      utilisateurId: utilisateur.id,
      utilisateurNom: nomVendeur,
      jourMetier: jour,
      horodatageLocal: local.toISOString(),
      lignes: lignesEnCause,
      message,
    });
    const nombre = (n: number) => `${n} médicament(s)`;
    const aSignaler: {
      type:
        | 'PRIX_DIVERGENT'
        | 'VENTE_UNITE_INTERDITE'
        | 'ORDONNANCE_NON_CONFIRMEE'
        | 'PRODUIT_ARCHIVE'
        | 'CONDITIONNEMENT_CONCURRENT';
      lignes: Prisma.InputJsonValue[];
      message: string;
    }[] = [
      {
        type: 'PRIX_DIVERGENT',
        lignes: causes.prixDivergents,
        message: `La vente ${numero} a été faite sur le poste à un prix différent du prix enregistré pour ${nombre(causes.prixDivergents.length)} : le prix du ticket a été gardé. Vérifiez les prix de ces fiches.`,
      },
      {
        type: 'VENTE_UNITE_INTERDITE',
        lignes: causes.uniteInterdite,
        message: `La vente ${numero} contient un médicament vendu à l'unité alors que sa fiche ne le permet pas.`,
      },
      {
        type: 'ORDONNANCE_NON_CONFIRMEE',
        lignes: causes.ordonnance,
        message: `La vente ${numero} contient un médicament sur ordonnance sans que l'ordonnance ait été confirmée.`,
      },
      {
        type: 'PRODUIT_ARCHIVE',
        lignes: causes.archives,
        message: `La vente ${numero} contient un médicament retiré du stock (archivé) : vérifiez sa fiche.`,
      },
      {
        type: 'CONDITIONNEMENT_CONCURRENT',
        lignes: concurrents,
        message: `Pour la vente ${numero}, le poste a entamé une nouvelle boîte alors qu'une boîte entamée existait déjà : comptez les boîtes ouvertes de ce médicament.`,
      },
    ];
    for (const a of aSignaler) {
      if (a.lignes.length === 0) continue;
      anomalies.push(
        await this.creerAnomalie(
          tx,
          ctx,
          a.type,
          'VENTE',
          corps.venteId,
          detailsVente(a.lignes, a.message),
        ),
      );
    }
    if (secours) {
      const ouverte = await tx.anomalie.findFirst({
        where: {
          pointDeVenteId,
          type: 'PLAGE_EPUISEE',
          statut: 'OUVERTE',
          pieceType: 'Poste',
          pieceId: ctx.poste.id,
        },
        select: { id: true },
      });
      if (!ouverte) {
        anomalies.push(
          await this.creerAnomalie(
            tx,
            ctx,
            'PLAGE_EPUISEE',
            'Poste',
            ctx.poste.id,
            {
              raison: 'PLAGE_EPUISEE',
              posteCode,
              numero,
              jourMetier: jour,
              message: `Le poste ${ctx.poste.libelle} n'avait plus de numéros de tickets réservés : il a utilisé des numéros de secours (${numero}). Connectez-le pour qu'il recharge ses numéros.`,
            },
          ),
        );
      }
    }
    const imprime = horsPlage as { numeroImprime: string } | null;
    if (imprime) {
      anomalies.push(
        await this.creerAnomalie(
          tx,
          ctx,
          'PLAGE_EPUISEE',
          'VENTE',
          corps.venteId,
          {
            raison: 'NUMERO_HORS_PLAGE',
            posteCode,
            numeroImprime: imprime.numeroImprime,
            numero,
            message: `Le ticket ${imprime.numeroImprime} du poste ${ctx.poste.libelle} porte un numéro qui ne lui était pas réservé : la vente est enregistrée sous le numéro ${numero}.`,
          },
        ),
      );
    }

    if (regularisation) {
      const raison = clos ? 'JOURNEE_CLOTUREE' : 'CAISSE_FERMEE';
      const cloture = clos
        ? await tx.clotureJournaliere.findUnique({
            where: {
              pointDeVenteId_jourMetier: {
                pointDeVenteId,
                jourMetier: s.jourMetier,
              },
            },
            select: { id: true, postesManquants: true },
          })
        : null;
      const manquants = Array.isArray(cloture?.postesManquants)
        ? (cloture.postesManquants as { sessionId?: string }[])
        : [];
      const posteManquantDeLaCloture = manquants.some(
        (p) => p?.sessionId === s.id,
      );
      const message = clos
        ? `La vente ${numero} du ${jourLisible(jourCaisse)} est arrivée après la clôture de cette journée : elle est enregistrée sur la journée du ${jourLisible(jourRattachement)} (régularisation). La journée clôturée n'a pas changé.`
        : `La vente ${numero} est arrivée après la fermeture de sa caisse (caisse de ${s.utilisateurNom}) : elle est enregistrée sur la journée du ${jourLisible(jourRattachement)} (régularisation). Vérifiez l'argent de cette caisse.`;
      anomalies.push(
        await this.creerAnomalie(
          tx,
          ctx,
          'REMONTEE_APRES_CLOTURE',
          'VENTE',
          corps.venteId,
          {
            raison,
            clotureId: cloture?.id ?? null,
            jourOrigine: jourCaisse,
            jourRattachement,
            posteManquantDeLaCloture,
            numero,
            total: corps.total,
            posteCode,
            sessionId: s.id,
            utilisateurId: utilisateur.id,
            utilisateurNom: nomVendeur,
            horodatageLocal: local.toISOString(),
            message,
          },
          s.utilisateurId ?? ctx.structure.adminId,
        ),
      );
    }

    await tx.auditLog.create({
      data: {
        userId: utilisateur.id,
        action: 'create',
        entityType: 'Vente',
        entityId: corps.venteId,
        ip: ctx.ip ?? null,
        metadata: {
          numero,
          typePiece: regularisation ? 'REGULARISATION' : 'VENTE',
          total: corps.total,
          nombreLignes: lignes.length,
          provisoire: allouees.some((a) => a.resteProvisoire > 0),
          origine: 'synchro',
          posteCode,
          sequence: e.sequence,
          ...(credit
            ? {
                credit: true,
                clientCreditId: credit.clientCreditId,
                dateLimite: credit.dateLimite,
              }
            : {}),
        },
      },
    });
    return {
      piece: {
        type: regularisation ? 'REGULARISATION' : 'VENTE',
        id: corps.venteId,
        numero,
      },
      anomalies,
    };
  }

  // ------------------------------------------------------ cahier de crédit hors ligne

  /**
   * Vente à crédit rejouée : droit `credit:write` en plus, un seul paiement CREDIT du total, client existant
   * de la pharmacie ou créé par le poste (sous son identifiant). Null si la vente n'est pas à crédit.
   * Rien n'est refusé sur le fond (date limite passée, reste déjà élevé) : la vente est déjà faite.
   */
  private async preparerCreditRejeu(
    tx: Tx,
    ctx: ContexteRejeu,
    corps: CorpsVenteDto,
    utilisateur: UtilisateurCharge,
  ): Promise<{
    clientCreditId: string;
    nomComplet: string;
    telephone: string | null;
    dateLimite: string | null;
  } | null> {
    if (!estVenteACredit(corps)) {
      if (corps.dateLimiteCredit !== undefined) {
        throw new RejetSynchro('EVENEMENT_INVALIDE', {
          champs: ['dateLimiteCredit'],
        });
      }
      return null;
    }
    if (
      !permissionsSuffisantes(
        [PERMISSIONS.CREDIT_WRITE],
        await ctx.chargerPermissions(utilisateur.id),
      )
    ) {
      throw new RejetSynchro('PERMISSION_INSUFFISANTE');
    }
    const champs: string[] = [];
    if (
      !(
        corps.paiements.length === 1 &&
        corps.paiements[0].mode === CODE_CREDIT &&
        corps.paiements[0].montant === corps.total
      )
    ) {
      champs.push('paiements');
    }
    if (corps.clientCreditId && corps.nouveauClientCredit) {
      champs.push('nouveauClientCredit');
    }
    if (!corps.clientCreditId && !corps.nouveauClientCredit) {
      champs.push('clientCreditId');
    }
    if (corps.dateLimiteCredit !== undefined) {
      const date = new Date(`${corps.dateLimiteCredit}T00:00:00.000Z`);
      if (
        Number.isNaN(date.getTime()) ||
        jourConakry(date) !== corps.dateLimiteCredit
      ) {
        champs.push('dateLimiteCredit');
      }
    }
    if (champs.length > 0) {
      throw new RejetSynchro('EVENEMENT_INVALIDE', { champs });
    }
    const structureId = ctx.structure.id;
    const dateLimite = corps.dateLimiteCredit ?? null;
    if (corps.clientCreditId) {
      const client = await tx.clientCredit.findFirst({
        where: { id: corps.clientCreditId, structureId },
        select: { id: true, nomComplet: true, telephone: true },
      });
      if (!client) throw new RejetSynchro('CLIENT_CREDIT_INTROUVABLE');
      return {
        clientCreditId: client.id,
        nomComplet: client.nomComplet,
        telephone: client.telephone,
        dateLimite,
      };
    }
    const nouveau = corps.nouveauClientCredit as NonNullable<
      CorpsVenteDto['nouveauClientCredit']
    >;
    if (nouveau.id) {
      const deja = await tx.clientCredit.findUnique({
        where: { id: nouveau.id },
        select: {
          id: true,
          structureId: true,
          nomComplet: true,
          telephone: true,
        },
      });
      if (deja) {
        if (deja.structureId !== structureId) {
          throw new RejetSynchro('IDENTIFIANT_DEJA_UTILISE');
        }
        return {
          clientCreditId: deja.id,
          nomComplet: deja.nomComplet,
          telephone: deja.telephone,
          dateLimite,
        };
      }
    }
    const cree = await tx.clientCredit.create({
      data: {
        ...(nouveau.id ? { id: nouveau.id } : {}),
        structureId,
        nomComplet: nouveau.nomComplet,
        telephone: nouveau.telephone ?? null,
        auteurId: utilisateur.id,
      },
      select: { id: true, nomComplet: true, telephone: true },
    });
    // Jamais le nom ni le téléphone dans le journal.
    await tx.auditLog.create({
      data: {
        userId: utilisateur.id,
        action: 'create',
        entityType: 'ClientCredit',
        entityId: cree.id,
        ip: ctx.ip ?? null,
        metadata: { structureId, origine: 'synchro', posteId: ctx.poste.id },
      },
    });
    return {
      clientCreditId: cree.id,
      nomComplet: cree.nomComplet,
      telephone: cree.telephone,
      dateLimite,
    };
  }

  /** Client du cahier créé sur le poste : l'identifiant du poste est gardé, un rejeu ne crée rien de plus. */
  private async appliquerClientCreditCree(
    tx: Tx,
    ctx: ContexteRejeu,
    corps: CorpsClientCreditCreeDto,
    utilisateur: UtilisateurCharge,
  ): Promise<ResultatApplication> {
    const structureId = ctx.structure.id;
    const piece = { type: 'CLIENT_CREDIT' as const, id: corps.id };
    const existant = await tx.clientCredit.findUnique({
      where: { id: corps.id },
      select: { structureId: true },
    });
    if (existant) {
      if (existant.structureId !== structureId) {
        throw new RejetSynchro('IDENTIFIANT_DEJA_UTILISE');
      }
      return { piece, dejaApplique: true };
    }
    await tx.clientCredit.create({
      data: {
        id: corps.id,
        structureId,
        nomComplet: corps.nomComplet,
        telephone: corps.telephone ?? null,
        note: corps.note ?? null,
        auteurId: utilisateur.id,
      },
    });
    // Jamais le nom, le téléphone ni la note dans le journal.
    await tx.auditLog.create({
      data: {
        userId: utilisateur.id,
        action: 'create',
        entityType: 'ClientCredit',
        entityId: corps.id,
        ip: ctx.ip ?? null,
        metadata: { structureId, origine: 'synchro', posteId: ctx.poste.id },
      },
    });
    return { piece };
  }

  /** Client du cahier modifié sur le poste : dernier écrit gagné, champ par champ ; rien ne change = déjà appliqué. */
  private async appliquerClientCreditModifie(
    tx: Tx,
    ctx: ContexteRejeu,
    corps: CorpsClientCreditModifieDto,
    utilisateur: UtilisateurCharge,
  ): Promise<ResultatApplication> {
    const structureId = ctx.structure.id;
    const piece = { type: 'CLIENT_CREDIT' as const, id: corps.id };
    const avant = await tx.clientCredit.findFirst({
      where: { id: corps.id, structureId },
    });
    if (!avant) throw new RejetSynchro('CLIENT_CREDIT_INTROUVABLE');
    const data: Prisma.ClientCreditUpdateInput = {};
    const champs: string[] = [];
    const { nomComplet, telephone, note } = corps.champs;
    if (nomComplet !== undefined && nomComplet !== avant.nomComplet) {
      data.nomComplet = nomComplet;
      champs.push('nomComplet');
    }
    if (telephone !== undefined && telephone !== avant.telephone) {
      data.telephone = telephone;
      champs.push('telephone');
    }
    if (note !== undefined && note !== avant.note) {
      data.note = note;
      champs.push('note');
    }
    if (champs.length === 0) return { piece, dejaApplique: true };
    await tx.clientCredit.update({ where: { id: avant.id }, data });
    // Les champs modifiés, jamais leurs valeurs.
    await tx.auditLog.create({
      data: {
        userId: utilisateur.id,
        action: 'update',
        entityType: 'ClientCredit',
        entityId: avant.id,
        ip: ctx.ip ?? null,
        metadata: {
          structureId,
          champs,
          origine: 'synchro',
          posteId: ctx.poste.id,
        },
      },
    });
    return { piece };
  }

  /**
   * Remboursement de crédit encaissé sur le poste. Jamais refusé pour son montant : l'argent est déjà dans
   * le tiroir (Q3). S'il dépasse le reste au rejeu (deux postes ont encaissé, ou une prise a été annulée),
   * il est gardé en entier et l'anomalie CREDIT_TROP_PERCU le signale au titulaire ; le reste ne descend
   * jamais sous 0 et le crédit est SOLDE. La route web, elle, garde son refus MONTANT_SUPERIEUR_AU_RESTE.
   * Même ordre de verrous que la route : journées, poste, client, puis caisse.
   */
  private async appliquerRemboursementCredit(
    tx: Tx,
    ctx: ContexteRejeu,
    corps: CorpsRemboursementCreditDto,
    utilisateur: UtilisateurCharge,
    local: Date,
    borne: Date,
  ): Promise<ResultatApplication> {
    const structureId = ctx.structure.id;
    const piece = { type: 'REMBOURSEMENT_CREDIT' as const, id: corps.id };
    if (corps.verseEnCaisse && !corps.sessionId) {
      throw new RejetSynchro('EVENEMENT_INVALIDE', { champs: ['sessionId'] });
    }
    await tx.$queryRaw`SELECT "id" FROM "ClientCredit" WHERE "id" = ${corps.clientId} AND "structureId" = ${structureId} FOR UPDATE`;
    const client = await tx.clientCredit.findFirst({
      where: { id: corps.clientId, structureId },
      select: { id: true, nomComplet: true },
    });
    if (!client) throw new RejetSynchro('CLIENT_CREDIT_INTROUVABLE');
    const existant = await tx.remboursementCredit.findUnique({
      where: { id: corps.id },
      select: { clientCreditId: true },
    });
    if (existant) {
      if (existant.clientCreditId !== client.id) {
        throw new RejetSynchro('IDENTIFIANT_DEJA_UTILISE');
      }
      return { piece, dejaApplique: true };
    }

    const avant = (await lireEtatsCredit(tx, structureId, [client.id])).get(
      client.id,
    );
    const resteAvant = avant?.etat.resteAPayer ?? 0;
    const tropPercu = Math.max(0, corps.montant - resteAvant);

    // Argent versé dans la caisse du poste : la caisse de l'événement, jamais « la caisse ouverte de l'auteur ».
    let mouvementCaisseId: string | null = null;
    let horsCaisse: {
      raison: 'CAISSE_FERMEE' | 'JOURNEE_CLOTUREE' | 'CAISSE_INCONNUE';
      sessionId: string;
      jourOrigine: string | null;
      responsableId: string | null;
      responsableNom: string | null;
    } | null = null;
    if (corps.verseEnCaisse && corps.sessionId) {
      const brute = await tx.sessionCaisse.findUnique({
        where: { id: corps.sessionId },
        select: { id: true, posteId: true },
      });
      if (!brute || brute.posteId !== ctx.poste.id) {
        horsCaisse = {
          raison: 'CAISSE_INCONNUE',
          sessionId: corps.sessionId,
          jourOrigine: null,
          responsableId: null,
          responsableNom: null,
        };
      } else {
        const s = await this.sessionsCaisse.verrouillerSession(tx, brute.id);
        if (s.statut === 'OUVERTE') {
          // Comme MOUVEMENT_CAISSE : une caisse ouverte reçoit l'argent même si son jour est clôturé.
          const mode = await tx.modePaiement.findUnique({
            where: { code: CODE_ESPECES },
            select: { id: true },
          });
          if (!mode) {
            throw new RejetSynchro('EVENEMENT_INVALIDE', { champs: ['mode'] });
          }
          await tx.mouvementCaisse.create({
            data: {
              id: corps.id,
              sessionCaisseId: s.id,
              pointDeVenteId: s.pointDeVenteId,
              type: 'APPORT',
              modePaiementId: mode.id,
              montant: corps.montant,
              motif: `Remboursement de crédit : ${client.nomComplet}`.slice(
                0,
                200,
              ),
              auteurId: utilisateur.id,
              horodatageLocal: local,
              evenementId: corps.id,
            },
          });
          mouvementCaisseId = corps.id;
        } else {
          // Caisse déjà fermée : aucun mouvement n'est ajouté à une caisse fermée ou incluse dans une clôture
          // (son bilan et l'export de sa journée ne bougent pas). Le remboursement est gardé, l'anomalie
          // demande au responsable de la caisse de recompter son tiroir.
          const jourCaisse = dateVersJour(s.jourMetier);
          const clos = await estJourCloture(tx, s.pointDeVenteId, jourCaisse);
          horsCaisse = {
            raison: clos ? 'JOURNEE_CLOTUREE' : 'CAISSE_FERMEE',
            sessionId: s.id,
            jourOrigine: jourCaisse,
            responsableId: s.utilisateurId,
            responsableNom: s.utilisateurNom,
          };
        }
      }
    }

    await tx.remboursementCredit.create({
      data: {
        id: corps.id,
        clientCreditId: client.id,
        montant: corps.montant,
        note: corps.note ?? null,
        verseEnCaisse: mouvementCaisseId !== null,
        mouvementCaisseId,
        auteurId: utilisateur.id,
        createdAt: borne,
      },
    });
    await tx.auditLog.create({
      data: {
        userId: utilisateur.id,
        action: 'create',
        entityType: 'RemboursementCredit',
        entityId: corps.id,
        ip: ctx.ip ?? null,
        metadata: {
          structureId,
          clientCreditId: client.id,
          montant: corps.montant,
          verseEnCaisse: mouvementCaisseId !== null,
          mouvementCaisseId,
          tropPercu,
          origine: 'synchro',
          posteId: ctx.poste.id,
        },
      },
    });

    const anomalies: { type: string; id: string }[] = [];
    const nomVendeur = `${utilisateur.prenom} ${utilisateur.nom}`.trim();
    if (tropPercu > 0) {
      anomalies.push(
        await this.creerAnomalie(
          tx,
          ctx,
          'CREDIT_TROP_PERCU',
          'RemboursementCredit',
          corps.id,
          {
            // Jamais le nom ni le téléphone du client : l'identifiant suffit pour retrouver sa fiche.
            clientCreditId: client.id,
            montant: corps.montant,
            resteAvant,
            tropPercu,
            posteCode: ctx.poste.code,
            utilisateurId: utilisateur.id,
            utilisateurNom: nomVendeur,
            horodatageLocal: local.toISOString(),
            message: `Un remboursement de crédit de ${formaterGnf(corps.montant)} GNF a été encaissé sur le poste ${ctx.poste.libelle} alors que le client ne devait plus que ${formaterGnf(resteAvant)} GNF : trop-perçu de ${formaterGnf(tropPercu)} GNF. L'argent est déjà encaissé et le remboursement est gardé en entier ; le crédit est soldé. Rendez la différence au client ou gardez-la pour un prochain crédit, puis classez l'anomalie.`,
          },
        ),
      );
    }
    if (horsCaisse) {
      const montant = `${formaterGnf(corps.montant)} GNF`;
      const message =
        horsCaisse.raison === 'CAISSE_INCONNUE'
          ? `Remboursement de crédit de ${montant} remonté du poste ${ctx.poste.libelle} pour une caisse inconnue : il est enregistré sans entrer dans aucune caisse. Vérifiez l'argent du poste.`
          : horsCaisse.raison === 'JOURNEE_CLOTUREE'
            ? `Remboursement de crédit de ${montant} remonté après la clôture de la journée du ${jourLisible(horsCaisse.jourOrigine as string)} (caisse de ${horsCaisse.responsableNom}) : recomptez le tiroir et rapprochez l'argent. Le remboursement est enregistré mais n'est dans aucune caisse, la journée clôturée n'a pas changé.`
            : `Remboursement de crédit de ${montant} remonté après la fermeture de la caisse de ${horsCaisse.responsableNom} : recomptez le tiroir et rapprochez l'argent. Le remboursement est enregistré mais n'est dans aucune caisse, la caisse fermée n'a pas changé.`;
      anomalies.push(
        await this.creerAnomalie(
          tx,
          ctx,
          'REMONTEE_APRES_CLOTURE',
          'RemboursementCredit',
          corps.id,
          {
            raison: `REMBOURSEMENT_CREDIT_${horsCaisse.raison}`,
            clientCreditId: client.id,
            montant: corps.montant,
            sessionId: horsCaisse.sessionId,
            jourOrigine: horsCaisse.jourOrigine,
            posteCode: ctx.poste.code,
            utilisateurId: utilisateur.id,
            utilisateurNom: nomVendeur,
            horodatageLocal: local.toISOString(),
            message,
          },
          horsCaisse.responsableId ?? ctx.structure.adminId,
        ),
      );
    }
    return { piece, ...(anomalies.length > 0 ? { anomalies } : {}) };
  }

  /** Date limite d'une prise à crédit modifiée sur le poste : jamais refusée parce qu'elle est passée. */
  private async appliquerDateLimite(
    tx: Tx,
    ctx: ContexteRejeu,
    corps: CorpsDateLimiteModifieeDto,
    utilisateur: UtilisateurCharge,
  ): Promise<ResultatApplication> {
    const structureId = ctx.structure.id;
    const piece = { type: 'ECHEANCE_CREDIT' as const, id: corps.venteId };
    const dateLimite = corps.dateLimite;
    if (dateLimite !== null) {
      const valide = new Date(`${dateLimite}T00:00:00.000Z`);
      if (
        Number.isNaN(valide.getTime()) ||
        jourConakry(valide) !== dateLimite
      ) {
        throw new RejetSynchro('EVENEMENT_INVALIDE', {
          champs: ['dateLimite'],
        });
      }
    }
    const vente = await tx.vente.findFirst({
      where: {
        id: corps.venteId,
        structureId,
        typePiece: { in: ['VENTE', 'REGULARISATION'] },
        clientCreditId: { not: null },
      },
      select: { clientCreditId: true },
    });
    if (!vente?.clientCreditId) throw new RejetSynchro('PRISE_INTROUVABLE');
    const clientId = vente.clientCreditId;
    await tx.$queryRaw`SELECT "id" FROM "ClientCredit" WHERE "id" = ${clientId} AND "structureId" = ${structureId} FOR UPDATE`;
    const etat = (await lireEtatsCredit(tx, structureId, [clientId])).get(
      clientId,
    );
    const prise = etat?.etat.prises.find((p) => p.venteId === corps.venteId);
    if (!prise) throw new RejetSynchro('PRISE_INTROUVABLE');
    if (prise.annulee) throw new RejetSynchro('PRISE_ANNULEE');
    if (!prise.nonSoldee) throw new RejetSynchro('PRISE_SOLDEE');
    const avant = await tx.echeanceCredit.findUnique({
      where: { venteId: corps.venteId },
      select: { dateLimite: true },
    });
    const avantJour = avant ? dateVersJour(avant.dateLimite) : null;
    if (avantJour === dateLimite) return { piece, dejaApplique: true };
    if (dateLimite === null) {
      await tx.echeanceCredit.delete({ where: { venteId: corps.venteId } });
    } else {
      await tx.echeanceCredit.upsert({
        where: { venteId: corps.venteId },
        create: {
          venteId: corps.venteId,
          dateLimite: jourVersDate(dateLimite),
        },
        update: { dateLimite: jourVersDate(dateLimite) },
      });
    }
    await tx.auditLog.create({
      data: {
        userId: utilisateur.id,
        action: 'update',
        entityType: 'EcheanceCredit',
        entityId: corps.venteId,
        ip: ctx.ip ?? null,
        metadata: {
          structureId,
          clientCreditId: clientId,
          avant: avantJour,
          apres: dateLimite,
          origine: 'synchro',
          posteId: ctx.poste.id,
        },
      },
    });
    return { piece };
  }

  // ------------------------------------------------------ gestionnaires caisse

  private async ouvrirSession(
    tx: Tx,
    ctx: ContexteRejeu,
    e: EvenementBrut,
    corps: CorpsSessionOuverteDto,
    utilisateur: UtilisateurCharge,
    local: Date,
    borne: Date,
  ): Promise<ResultatApplication> {
    const existante = await tx.sessionCaisse.findUnique({
      where: { id: corps.sessionId },
      select: { id: true, posteId: true },
    });
    if (existante) {
      if (existante.posteId !== ctx.poste.id) {
        throw new RejetSynchro('IDENTIFIANT_DEJA_UTILISE');
      }
      return { piece: { type: 'SESSION', id: existante.id } };
    }

    const anomalies: { type: string; id: string }[] = [];
    const ouverte = await tx.sessionCaisse.findFirst({
      where: { posteId: ctx.poste.id, statut: 'OUVERTE' },
      select: { id: true },
    });
    if (ouverte) {
      // La fermeture de l'ancienne caisse n'est jamais arrivée : un poste n'a qu'une
      // caisse ouverte, on la ferme sans comptage (D647).
      const ancienne = await this.sessionsCaisse.verrouillerSession(
        tx,
        ouverte.id,
      );
      anomalies.push(
        ...(await this.fermerParRejeu(tx, ctx, ancienne, {
          auteurId: utilisateur.id,
          evenementFermetureId: `fermeture-implicite:${e.evenementId}`,
        })),
      );
      anomalies.push(
        await this.creerAnomalie(
          tx,
          ctx,
          'SEQUENCE_MANQUANTE',
          'SessionCaisse',
          ancienne.id,
          {
            raison: 'FERMETURE_MANQUANTE',
            sessionId: ancienne.id,
            posteCode: ctx.poste.code,
            utilisateurNom: ancienne.utilisateurNom,
            jourMetier: jourConakry(ancienne.jourMetier),
            message: `La fermeture de la caisse de ${ancienne.utilisateurNom} sur ${ctx.poste.libelle} n'est jamais arrivée : elle a été fermée automatiquement, sans comptage, à l'ouverture de la caisse suivante. Vérifiez l'argent de ce tiroir.`,
          },
        ),
      );
    }

    const jourLocal = jourConakry(borne);
    let jour = jourLocal;
    let jourMetierOrigine: Date | null = null;
    if (await estJourCloture(tx, ctx.poste.pointDeVenteId, jourLocal)) {
      jour = (
        await jourDeRattachement(tx, ctx.poste.pointDeVenteId, new Date())
      ).jour;
      jourMetierOrigine = jourVersDate(jourLocal);
    }
    const creee = await tx.sessionCaisse.create({
      data: {
        id: corps.sessionId,
        pointDeVenteId: ctx.poste.pointDeVenteId,
        posteId: ctx.poste.id,
        utilisateurId: utilisateur.id,
        utilisateurNom: `${utilisateur.prenom} ${utilisateur.nom}`.trim(),
        jourMetier: jourVersDate(jour),
        jourMetierOrigine,
        ouverteLe: new Date(),
        ouverteLeLocal: local,
        evenementOuvertureId: e.evenementId,
      },
      select: { id: true },
    });
    return {
      piece: { type: 'SESSION', id: creee.id },
      ...(anomalies.length > 0 ? { anomalies } : {}),
    };
  }

  private async enregistrerMouvement(
    tx: Tx,
    ctx: ContexteRejeu,
    corps: CorpsMouvementCaisseDto,
    auteurId: string,
    local: Date,
  ): Promise<ResultatApplication> {
    const s = await this.sessionDuPoste(tx, ctx, corps.sessionId);
    if (s.statut !== 'OUVERTE') throw new RejetSynchro('SESSION_FERMEE');
    const existant = await tx.mouvementCaisse.findUnique({
      where: { id: corps.mouvementId },
      select: { id: true, sessionCaisseId: true },
    });
    if (existant) {
      if (existant.sessionCaisseId !== s.id) {
        throw new RejetSynchro('IDENTIFIANT_DEJA_UTILISE');
      }
      return { piece: { type: 'MOUVEMENT_CAISSE', id: existant.id } };
    }
    // Un mode désactivé depuis reste accepté : l'argent a bougé (D648).
    const mode = await tx.modePaiement.findUnique({
      where: { code: corps.mode ?? CODE_ESPECES },
      select: { id: true },
    });
    if (!mode) {
      throw new RejetSynchro('EVENEMENT_INVALIDE', { champs: ['mode'] });
    }
    await tx.mouvementCaisse.create({
      data: {
        id: corps.mouvementId,
        sessionCaisseId: s.id,
        pointDeVenteId: s.pointDeVenteId,
        type: corps.type,
        modePaiementId: mode.id,
        montant: corps.montant,
        motif: corps.motif,
        auteurId,
        horodatageLocal: local,
        evenementId: corps.mouvementId,
      },
    });
    return { piece: { type: 'MOUVEMENT_CAISSE', id: corps.mouvementId } };
  }

  private async fermerParRejeu(
    tx: Tx,
    ctx: ContexteRejeu,
    s: SessionChargee,
    o: {
      auteurId: string;
      comptageFermeture?: EntreeComptage;
      commentaire?: string;
      horodatageLocal?: Date | null;
      evenementFermetureId: string;
    },
  ): Promise<{ type: string; id: string }[]> {
    const { bilan, anomalies } =
      await this.sessionsCaisse.fermerSessionVerrouillee(tx, s, ctx.structure, {
        auteurId: o.auteurId,
        comptageFermeture: o.comptageFermeture,
        commentaire: o.commentaire,
        exigerComptage: false,
        exigerCommentaire: false,
        fermeeLeLocal: o.horodatageLocal,
        evenementFermetureId: o.evenementFermetureId,
        horodatageLocalComptage: o.horodatageLocal,
      });
    const resultat: { type: string; id: string }[] = [...anomalies];
    const jour = jourConakry(s.jourMetier);
    const theoriqueEspeces =
      bilan.theorique.find((t) => t.mode === CODE_ESPECES)?.montant ?? null;
    const compteEspeces =
      bilan.compte.find((c) => c.mode === CODE_ESPECES)?.montant ?? null;

    if (compteEspeces === null) {
      resultat.push(
        await this.creerAnomalie(
          tx,
          ctx,
          'ECART_CAISSE',
          'SessionCaisse',
          s.id,
          {
            posteCode: ctx.poste.code,
            utilisateurId: s.utilisateurId,
            utilisateurNom: s.utilisateurNom,
            jourMetier: jour,
            raison: 'COMPTAGE_FERMETURE_ABSENT',
            theorique: theoriqueEspeces,
            compte: null,
            ecart: null,
            message: `La caisse de ${s.utilisateurNom} a été fermée sur le poste sans comptage des billets : l'argent du tiroir n'a pas été vérifié.`,
          },
        ),
      );
    }

    const cloture = await tx.clotureJournaliere.findUnique({
      where: {
        pointDeVenteId_jourMetier: {
          pointDeVenteId: s.pointDeVenteId,
          jourMetier: s.jourMetier,
        },
      },
    });
    if (cloture) {
      const manquants = cloture.postesManquants as unknown as {
        sessionId?: string;
      }[];
      resultat.push(
        await this.creerAnomalie(
          tx,
          ctx,
          'REMONTEE_APRES_CLOTURE',
          'SessionCaisse',
          s.id,
          {
            raison: 'CAISSE_FERMEE_APRES_CLOTURE',
            clotureId: cloture.id,
            jourCloture: jourConakry(cloture.jourMetier),
            posteManquantDeLaCloture: manquants.some(
              (m) => m.sessionId === s.id,
            ),
            posteCode: ctx.poste.code,
            sessionId: s.id,
            utilisateurId: s.utilisateurId,
            utilisateurNom: s.utilisateurNom,
            nombrePieces:
              bilan.activite.nombreVentes + bilan.activite.nombreAnnulations,
            montantEncaisse: bilan.activite.montantEncaisse,
            theoriqueEspeces,
            compteEspeces,
            ecartEspeces: bilan.ecartEspeces,
            message: `La caisse de ${s.utilisateurNom} (journée du ${jourLisible(jour)}, déjà clôturée) a été fermée après la clôture : son argent (${formaterGnf(bilan.activite.montantEncaisse)} GNF encaissés) n'est compté dans aucune clôture. Vérifiez-le et rapprochez-le.`,
          },
        ),
      );
    }
    return resultat;
  }

  // ------------------------------------------------- attente et saut de trou

  /** Applique les événements en attente dès que le trou est comblé. */
  private async drainer(ctx: ContexteRejeu): Promise<ResultatEvenement[]> {
    const resultats: ResultatEvenement[] = [];
    let precedente = -1;
    for (;;) {
      const poste = await this.prisma.poste.findUniqueOrThrow({
        where: { id: ctx.poste.id },
        select: { derniereSequenceAppliquee: true },
      });
      const derniere = poste.derniereSequenceAppliquee;
      if (derniere === precedente) return resultats;
      precedente = derniere;
      const ligne = await this.prisma.evenementSynchro.findUnique({
        where: {
          posteId_sequence: { posteId: ctx.poste.id, sequence: derniere + 1 },
        },
      });
      if (!ligne || ligne.statut !== 'EN_ATTENTE') return resultats;
      const resultat = await this.traiterUn(
        ctx,
        {
          evenementId: ligne.evenementId,
          sequence: ligne.sequence,
          type: ligne.type,
          horodatageLocal: ligne.horodatageLocal?.toISOString() ?? null,
          utilisateurId: ligne.utilisateurId,
          corps: ligne.corps,
        },
        ligne.empreinte,
        true,
      );
      resultats.push(resultat);
      if (
        resultat.statut === 'EN_ATTENTE' ||
        resultat.statut === 'A_RENVOYER'
      ) {
        return resultats;
      }
    }
  }

  /** Après 24 h d'attente, saute le trou : un poste n'est jamais bloqué à vie (D642). */
  private async sauterTrouAncien(ctx: ContexteRejeu): Promise<boolean> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await verrouillerJourneesPartage(tx, ctx.structure.id);
        const derniere = await this.verrouillerPoste(tx, ctx.poste.id);
        const suivante = await tx.evenementSynchro.findUnique({
          where: {
            posteId_sequence: { posteId: ctx.poste.id, sequence: derniere + 1 },
          },
          select: { id: true },
        });
        if (suivante) return false;
        const premier = await tx.evenementSynchro.findFirst({
          where: { posteId: ctx.poste.id, statut: 'EN_ATTENTE' },
          orderBy: { sequence: 'asc' },
          select: { sequence: true },
        });
        const ancien = await tx.evenementSynchro.findFirst({
          where: { posteId: ctx.poste.id, statut: 'EN_ATTENTE' },
          orderBy: { recuLe: 'asc' },
          select: { recuLe: true },
        });
        if (
          !premier ||
          !ancien ||
          ancien.recuLe.getTime() >= Date.now() - DELAI_SAUT_MS
        ) {
          return false;
        }
        const nombre = premier.sequence - 1 - derniere;
        const a = derniere + 1;
        const b = premier.sequence - 1;
        await this.creerAnomalie(
          tx,
          ctx,
          'SEQUENCE_MANQUANTE',
          'Poste',
          ctx.poste.id,
          {
            raison: 'SEQUENCE_MANQUANTE',
            posteCode: ctx.poste.code,
            premiere: a,
            derniere: b,
            nombre,
            message: `Le poste ${ctx.poste.libelle} n'a jamais envoyé ${nombre} opération(s) de caisse (numéros ${a} à ${b}) depuis plus de 24 heures : les opérations suivantes ont été enregistrées sans elles. Vérifiez la caisse de ce poste.`,
          },
        );
        await tx.poste.update({
          where: { id: ctx.poste.id },
          data: { derniereSequenceAppliquee: b },
        });
        return true;
      }, OPTIONS_TRANSACTION);
    } catch (erreur) {
      this.logger.warn(
        `synchro.saut_echec posteId=${ctx.poste.id} erreur=${erreur instanceof Error ? erreur.name : 'inconnue'}`,
      );
      return false;
    }
  }
}
