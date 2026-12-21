import { randomUUID } from 'node:crypto';
import type { Prisma } from 'generated/prisma/client';
import { CorpsOperationEcarteeDto, TYPES_EVENEMENT } from '../dto/synchro.dto';
import { TYPES_ANOMALIE } from '../dto/anomalies.dto';
import { libelleAnomalie } from '../domaine/anomalies';
import { SynchroService, type ContexteRejeu } from './synchro.service';
import { permissionsRequisesPourType, resumeEvenement } from './rejeu-regles';
import { validerCorps } from './valider-corps';

const corpsValide = () => ({
  evenementIdEcarte: randomUUID(),
  typeEcarte: 'VENTE',
  motif: '400',
  resume: 'VENTE, total 12000',
});

describe('OPERATION_ECARTEE : corps', () => {
  it('le type est accepté, sans droit propre', () => {
    expect(TYPES_EVENEMENT).toContain('OPERATION_ECARTEE');
    expect(permissionsRequisesPourType('OPERATION_ECARTEE')).toEqual([]);
  });

  it('un corps valide passe, le résumé est facultatif', async () => {
    expect(
      (await validerCorps(CorpsOperationEcarteeDto, corpsValide())).ok,
    ).toBe(true);
    const sans: Partial<ReturnType<typeof corpsValide>> = corpsValide();
    delete sans.resume;
    expect((await validerCorps(CorpsOperationEcarteeDto, sans)).ok).toBe(true);
  });

  it.each([
    ['clé en trop', { vente: { total: 1 } }],
    ['identifiant non UUID', { evenementIdEcarte: 'abc' }],
    ['type écarté inconnu', { typeEcarte: 'AUTRE' }],
    ['motif inconnu', { motif: '500' }],
    ['résumé trop long', { resume: 'x'.repeat(201) }],
  ])('refuse : %s', async (_nom, ecart) => {
    const verdict = await validerCorps(CorpsOperationEcarteeDto, {
      ...corpsValide(),
      ...ecart,
    });
    expect(verdict.ok).toBe(false);
  });

  it("le type d'anomalie est connu et a son libellé", () => {
    expect(TYPES_ANOMALIE).toContain('OPERATION_ECARTEE');
    expect(libelleAnomalie('OPERATION_ECARTEE', 'Poste', {})).toBe(
      'Opération du poste mise de côté',
    );
  });

  it('le résumé stocké ne contient que type et identifiant écartés', () => {
    const r = resumeEvenement('OPERATION_ECARTEE', {
      ...corpsValide(),
      resume: 'secret',
    });
    expect(JSON.stringify(r)).not.toContain('secret');
  });
});

interface LigneFausse {
  evenementId: string;
  sequence: number;
  statut?: string;
}
interface DonneesAnomalie {
  type: string;
  pointDeVenteId: string;
  attribueeAId: string | null;
  details: Record<string, unknown>;
}
type RechercheLigne = {
  where: {
    evenementId?: string;
    posteId_sequence?: { sequence: number };
  };
};

/** Base en mémoire : tout modèle non prévu lève une erreur (aucune écriture de stock ni de caisse). */
function fabriquerTx() {
  const etat = {
    derniere: 4,
    lignes: [] as LigneFausse[],
    anomalies: [] as DonneesAnomalie[],
  };
  const permis: Record<string, unknown> = {
    $executeRaw: () => Promise.resolve(0),
    $queryRaw: () =>
      Promise.resolve([{ derniereSequenceAppliquee: etat.derniere }]),
    evenementSynchro: {
      findUnique: ({ where }: RechercheLigne) =>
        Promise.resolve(
          where.evenementId !== undefined
            ? (etat.lignes.find((l) => l.evenementId === where.evenementId) ??
                null)
            : (etat.lignes.find(
                (l) => l.sequence === where.posteId_sequence?.sequence,
              ) ?? null),
        ),
      create: ({ data }: { data: LigneFausse }) => {
        etat.lignes.push(data);
        return Promise.resolve();
      },
      update: () => Promise.resolve(),
    },
    poste: {
      update: ({ data }: { data: { derniereSequenceAppliquee: number } }) => {
        etat.derniere = data.derniereSequenceAppliquee;
        return Promise.resolve();
      },
    },
    anomalie: {
      create: ({ data }: { data: DonneesAnomalie }) => {
        etat.anomalies.push(data);
        return Promise.resolve({ id: `anomalie-${etat.anomalies.length}` });
      },
    },
  };
  const tx = new Proxy(permis, {
    get(cible, nom: string): unknown {
      if (!(nom in cible)) throw new Error(`Écriture inattendue : ${nom}`);
      return cible[nom];
    },
  }) as unknown as Prisma.TransactionClient;
  return { tx, etat };
}

const ctx: ContexteRejeu = {
  structure: { id: 's1', nom: 'Pharmacie', adminId: 'titulaire' },
  poste: {
    id: 'p1',
    code: 'P-01',
    libelle: 'Poste 1',
    pointDeVenteId: 'pdv1',
    ordre: 1,
  },
  aRenvoyer: false,
  echecImprevu: null,
  chargerUtilisateur: () =>
    Promise.resolve({
      id: 'titulaire',
      prenom: 'Aïssatou',
      nom: 'Diallo',
      structureId: 's1',
    } as never),
  chargerPermissions: () => Promise.resolve([]),
};

function evenement(corps: unknown, sequence = 5) {
  return {
    evenementId: randomUUID(),
    sequence,
    type: 'OPERATION_ECARTEE',
    horodatageLocal: new Date().toISOString(),
    utilisateurId: 'titulaire',
    corps,
  };
}

interface ResultatFaux {
  statut: string;
  anomalies?: { type: string; id: string }[];
}
type Traiter = (
  tx: Prisma.TransactionClient,
  ctx: ContexteRejeu,
  e: ReturnType<typeof evenement>,
  empreinte: string,
  differe: boolean,
) => Promise<ResultatFaux>;

function traiter(
  tx: Prisma.TransactionClient,
  e: ReturnType<typeof evenement>,
): Promise<ResultatFaux> {
  const service = new SynchroService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const interne = service as unknown as {
    traiterDansTransaction: Traiter;
  };
  return interne.traiterDansTransaction(tx, ctx, e, 'empreinte', false);
}

describe('OPERATION_ECARTEE : application', () => {
  it("avance la séquence et crée l'anomalie sans écrire de stock ni de caisse", async () => {
    const { tx, etat } = fabriquerTx();
    const corps = corpsValide();
    const r = await traiter(tx, evenement(corps));
    expect(r.statut).toBe('APPLIQUE');
    expect(r.anomalies).toEqual([
      { type: 'OPERATION_ECARTEE', id: 'anomalie-1' },
    ]);
    expect(etat.derniere).toBe(5);
    expect(etat.anomalies).toHaveLength(1);
    expect(etat.anomalies[0]).toMatchObject({
      type: 'OPERATION_ECARTEE',
      pointDeVenteId: 'pdv1',
      attribueeAId: 'titulaire',
    });
    expect(etat.anomalies[0].details).toMatchObject({
      evenementIdEcarte: corps.evenementIdEcarte,
      typeEcarte: 'VENTE',
      motif: '400',
      resume: 'VENTE, total 12000',
      posteCode: 'P-01',
    });
  });

  it('est idempotente : même evenementId, DEJA_APPLIQUE, une seule anomalie', async () => {
    const { tx, etat } = fabriquerTx();
    const e = evenement(corpsValide());
    expect((await traiter(tx, e)).statut).toBe('APPLIQUE');
    const seconde = await traiter(tx, e);
    expect(seconde.statut).toBe('DEJA_APPLIQUE');
    expect(etat.anomalies).toHaveLength(1);
  });

  it('un corps invalide est rejeté sans avancer la séquence', async () => {
    const { tx, etat } = fabriquerTx();
    await expect(
      traiter(tx, evenement({ ...corpsValide(), motif: 'x' })),
    ).rejects.toMatchObject({ code: 'EVENEMENT_INVALIDE' });
    expect(etat.anomalies).toHaveLength(0);
    expect(etat.derniere).toBe(4);
  });
});
