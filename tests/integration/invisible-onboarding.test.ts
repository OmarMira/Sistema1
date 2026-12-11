import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parsePDF } from '@/lib/pdf-parser';
import { db } from '@/lib/db';
import { clearDatabase, createTestCompany } from '../helpers/factories';
import { invalidateAllProfilesCache } from '@/lib/bank-profile-service';

// Inference boundary: the learning call goes through the import AI client, which
// talks to the installation's configured provider. Only that external call is
// substituted; everything else below runs as the product does.
const mockRequestProfile = vi.fn();

vi.mock('@/lib/import-ai-client', () => {
  return {
    requestImportProfile: (systemPrompt: string, userPrompt: string, timeoutMs: number) =>
      mockRequestProfile(systemPrompt, userPrompt, timeoutMs)
  };
});

let customGetDocumentMock: any = null;

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', async (importOriginal) => {
  const original = await importOriginal<any>();
  return {
    ...original,
    GlobalWorkerOptions: original.GlobalWorkerOptions || {},
    getDocument: (...args: any[]) => {
      if (customGetDocumentMock) {
        return customGetDocumentMock(...args);
      }
      return original.getDocument(...args);
    },
  };
});

// Helper to generate dynamic mock PDF block structures for testing
const createPdfItems = (
  bankName: string,
  balanceStr: string,
  txs: Array<{ date: string; desc: string; amount: string }>
) => {
  const items = [
    { str: bankName, transform: [1, 0, 0, 1, 100, 750], width: 100, height: 10 },
    { str: 'Cuenta: 987-654321', transform: [1, 0, 0, 1, 100, 720], width: 100, height: 10 },
  ];
  if (balanceStr) {
    const [init, final] = balanceStr.split('|');
    if (init) {
      items.push({ str: `Saldo Inicial: $${init}`, transform: [1, 0, 0, 1, 100, 700], width: 100, height: 10 });
    }
    if (final) {
      items.push({ str: `Saldo Final: $${final}`, transform: [1, 0, 0, 1, 100, 680], width: 100, height: 10 });
    }
  }
  let currentY = 600;
  for (const tx of txs) {
    items.push({ str: tx.date, transform: [1, 0, 0, 1, 100, currentY], width: 50, height: 10 });
    items.push({ str: tx.desc, transform: [1, 0, 0, 1, 220, currentY], width: 100, height: 10 });
    items.push({ str: tx.amount, transform: [1, 0, 0, 1, 500, currentY], width: 50, height: 10 });
    currentY -= 20;
  }
  return items;
};

describe('AI-driven Invisible Onboarding & Self-Healing Integration Tests', () => {
  // S1 (Wave 5): learned profiles are company-scoped, so a parse that must persist
  // what it learned has to say which tenant is importing. Each test gets its own
  // company; test factories do not register @example.com members, so the company
  // is removed explicitly in afterEach.
  const COMPANY_IDS: string[] = [];
  let companyId: string;

  beforeEach(async () => {
    await clearDatabase();
    await db.bankProfile.deleteMany({});
    invalidateAllProfilesCache();
    customGetDocumentMock = null;
    mockRequestProfile.mockReset();
    const company = await createTestCompany(`Invisible onboarding ${Date.now()}`, 'BUSINESS', {
      seedEntitlements: false,
    });
    COMPANY_IDS.push(company.id);
    companyId = company.id;
  });

  afterEach(async () => {
    await clearDatabase();
    await db.bankProfile.deleteMany({});
    invalidateAllProfilesCache();
    const ids = COMPANY_IDS.splice(0);
    if (ids.length > 0) {
      await db.company.deleteMany({ where: { id: { in: ids } } });
    }
    customGetDocumentMock = null;
    vi.restoreAllMocks();
  });

  it('debe inferir el formato y devolver una propuesta pendiente de aprobación sin guardarla (requiresReview -> true)', async () => {
    // 1. Mock the LLM output for "Banco Galicia Onboard" layout
    mockRequestProfile.mockResolvedValue(JSON.stringify({
              bankName: 'Banco Galicia Onboard',
              fingerprints: ['Galicia Onboard', 'Galicia Onboard Business'],
              config: {
                layoutType: 'SINGLE_AMOUNT_COLUMN',
                lineGroupingTolerancePx: 5,
                numberFormat: {
                  decimalSeparator: ',',
                  thousandsSeparator: '.',
                  negativeIndicator: '-',
                  negativePosition: 'PREFIX'
                },
                rules: {
                  anchor: {
                    regex: '^\\d{2}/\\d{2}/\\d{4}$',
                    columnRange: [0.0, 0.20]
                  },
                  columns: {
                    date: [0.0, 0.20],
                    description: [0.20, 0.80],
                    amount: [0.80, 1.00]
                  },
                  metadata: {
                    accountNumber: [{ regex: 'Cuenta:\\s*([0-9-]+)', captureGroup: 1 }],
                    initialBalance: [{ regex: 'Saldo Inicial:\\s*\\$?([0-9.,-]+)', captureGroup: 1 }],
                    finalBalance: [{ regex: 'Saldo Final:\\s*\\$?([0-9.,-]+)', captureGroup: 1 }]
                  }
                }
              }
    }));

    customGetDocumentMock = vi.fn().mockReturnValue({
      promise: Promise.resolve({
        numPages: 1,
        getPage: async () => ({
          getTextContent: async () => ({
            items: createPdfItems('Banco Galicia Onboard', '1.000,00|1.400,00', [
              { date: '10/05/2026', desc: 'Deposito Mock Galicia', amount: '400,00' }
            ])
          })
        })
      })
    });

    // 2. Run parsePDF
    const result = await parsePDF(Buffer.from('mock_unknown_galicia_onboard_statement'), {
      companyId,
    });

    // 3. The statement parses with the inferred format, but no movement is
    //    importable while the learned profile is an unapproved proposal.
    expect(result.mathValid).toBe(true);
    expect(result.accountNo).toBe('987-654321');
    expect(result.requiresProfileApproval).toBe(true);
    expect(result.transactions).toEqual([]);
    expect(result.profilePreview?.transactionCount).toBe(1);
    expect(result.profilePreview?.openingBalance).toBe(1000);
    expect(result.profilePreview?.closingBalance).toBe(1400);
    expect(result.profilePreview?.inflows).toBe(400);
    expect(result.profilePreview?.outflows).toBe(0);
    expect(result.profilePreview?.mathValid).toBe(true);
    expect(result.profilePreview?.profile.bankName).toBe('Banco Galicia Onboard');
    expect(result.profilePreview?.profile.requiresReview).toBe(true);
    expect(result.profilePreview?.profile.isActive).toBe(false);
    expect(result.warnings).toContain(
      'El formato del extracto requiere aprobación antes de importar movimientos.',
    );
    expect(mockRequestProfile).toHaveBeenCalledTimes(1);

    // 4. Inference cannot create or overwrite a stored profile
    //    (src/lib/bank-profile-onboarding.ts:396-401, buildTransientProfile :35-54).
    expect(await db.bankProfile.count()).toBe(0);
  });

  it('debe activar Self-Healing si la reconciliación falla con el perfil existente, re-onboardear con el LLM y corregir el perfil bancario', async () => {
    // 1. Crear un perfil erróneo en la base de datos (con anchor regex errónea que no encuentra transacciones)
    await db.bankProfile.create({
      data: {
        bankId: 'galicia-healing-unique',
        bankName: 'Banco Galicia Healing',
        fingerprints: JSON.stringify(['Galicia Healing', 'Galicia Healing Business']),
        requiresReview: false,
        isActive: true,
        config: JSON.stringify({
          layoutType: 'SINGLE_AMOUNT_COLUMN',
          lineGroupingTolerancePx: 5,
          numberFormat: {
            decimalSeparator: ',',
            thousandsSeparator: '.',
            negativeIndicator: '-',
            negativePosition: 'PREFIX'
          },
          rules: {
            anchor: {
              regex: '^FECHA_INCORRECTA$', // Hará que no parsee ninguna transacción
              columnRange: [0.0, 0.20]
            },
            columns: {
              date: [0.0, 0.20],
              description: [0.20, 0.80],
              amount: [0.80, 1.00]
            },
            metadata: {
              accountNumber: [{ regex: 'Cuenta:\\s*([0-9-]+)', captureGroup: 1 }],
              initialBalance: [{ regex: 'Saldo Inicial:\\s*\\$?([0-9.,-]+)', captureGroup: 1 }],
              finalBalance: [{ regex: 'Saldo Final:\\s*\\$?([0-9.,-]+)', captureGroup: 1 }]
            }
          }
        })
      }
    });

    // 2. Mockear la respuesta del LLM durante el Self-Healing para que devuelva la configuración correcta
    mockRequestProfile.mockResolvedValue(JSON.stringify({
              bankName: 'Banco Galicia Healing',
              fingerprints: ['Galicia Healing', 'Galicia Healing Business'],
              config: {
                layoutType: 'SINGLE_AMOUNT_COLUMN',
                lineGroupingTolerancePx: 5,
                numberFormat: {
                  decimalSeparator: ',',
                  thousandsSeparator: '.',
                  negativeIndicator: '-',
                  negativePosition: 'PREFIX'
                },
                rules: {
                  anchor: {
                    regex: '^\\d{2}/\\d{2}/\\d{4}$', // Regex corregida
                    columnRange: [0.0, 0.20]
                  },
                  columns: {
                    date: [0.0, 0.20],
                    description: [0.20, 0.80],
                    amount: [0.80, 1.00]
                  },
                  metadata: {
                    accountNumber: [{ regex: 'Cuenta:\\s*([0-9-]+)', captureGroup: 1 }],
                    initialBalance: [{ regex: 'Saldo Inicial:\\s*\\$?([0-9.,-]+)', captureGroup: 1 }],
                    finalBalance: [{ regex: 'Saldo Final:\\s*\\$?([0-9.,-]+)', captureGroup: 1 }]
                  }
                }
              }
    }));

    // 3. Mockear el PDF con transacciones correctas
    customGetDocumentMock = vi.fn().mockReturnValue({
      promise: Promise.resolve({
        numPages: 1,
        getPage: async () => ({
          getTextContent: async () => ({
            items: createPdfItems('Banco Galicia Healing', '1.000,00|1.400,00', [
              { date: '10/05/2026', desc: 'Deposito Mock Galicia', amount: '400,00' }
            ])
          })
        })
      })
    });

    // 4. Parsar el PDF
    const result = await parsePDF(Buffer.from('mock_galicia_healing_statement'), { companyId });

    // 5. The healed format parses the statement, but the healed profile is a
    //    proposal: its movements are withheld for approval, not imported.
    expect(result.requiresProfileApproval).toBe(true);
    expect(result.transactions).toEqual([]);
    expect(result.profilePreview?.transactionCount).toBe(1);
    expect(result.profilePreview?.openingBalance).toBe(1000);
    expect(result.profilePreview?.closingBalance).toBe(1400);
    expect(result.profilePreview?.inflows).toBe(400);
    expect(result.profilePreview?.mathValid).toBe(true);
    expect(result.profilePreview?.profile.requiresReview).toBe(true);
    expect(result.warnings).toContain(
      'El formato del extracto requiere aprobación antes de importar movimientos.',
    );

    // 6. Self-healing never writes: the stored tenant row keeps its bankId, its
    //    previous decision (requiresReview: false) and its broken config
    //    (src/lib/bank-profile-onboarding.ts:396-401).
    const stored = await db.bankProfile.findMany({
      where: { bankId: 'galicia-healing-unique' },
    });
    expect(stored.length).toBe(1);
    expect(stored[0].bankId).toBe('galicia-healing-unique');
    expect(stored[0].requiresReview).toBe(false);
    expect(JSON.parse(stored[0].config).rules.anchor.regex).toBe('^FECHA_INCORRECTA$');
  });

  it('debe actualizar el perfil existente si el Jaccard index es >= 0.6 en lugar de crear uno duplicado', async () => {
    // 1. Crear un perfil existente con fingerprints
    await db.bankProfile.create({
      data: {
        bankId: 'galicia-business-existente',
        bankName: 'Banco Galicia Existente',
        fingerprints: JSON.stringify(['Galicia Jaccard A1', 'Galicia Jaccard A2', 'Galicia Jaccard A3', 'Galicia Jaccard A4']),
        requiresReview: false,
        isActive: true,
        config: JSON.stringify({
          layoutType: 'SINGLE_AMOUNT_COLUMN',
          lineGroupingTolerancePx: 5,
          numberFormat: { decimalSeparator: ',', thousandsSeparator: '.', negativeIndicator: '-', negativePosition: 'PREFIX' },
          rules: {
            anchor: { regex: '^\\d{2}/\\d{2}/\\d{4}$', columnRange: [0.0, 0.20] },
            columns: { date: [0.0, 0.20], description: [0.20, 0.80], amount: [0.80, 1.00] },
            metadata: {
              accountNumber: [{ regex: 'Cuenta:\\s*([0-9-]+)', captureGroup: 1 }],
              initialBalance: [{ regex: 'Saldo Inicial:\\s*\\$?([0-9.,-]+)', captureGroup: 1 }],
              finalBalance: [{ regex: 'Saldo Final:\\s*\\$?([0-9.,-]+)', captureGroup: 1 }]
            }
          }
        })
      }
    });

    // 2. Mockear el LLM para retornar un perfil con fingerprints similares (Jaccard >= 0.6)
    mockRequestProfile.mockResolvedValue(JSON.stringify({
              bankName: 'Banco Galicia Existente Modificado',
              fingerprints: ['Galicia Jaccard A1', 'Galicia Jaccard A2', 'Galicia Jaccard A3', 'Galicia Jaccard A5'],
              config: {
                layoutType: 'SINGLE_AMOUNT_COLUMN',
                lineGroupingTolerancePx: 5,
                numberFormat: { decimalSeparator: ',', thousandsSeparator: '.', negativeIndicator: '-', negativePosition: 'PREFIX' },
                rules: {
                  anchor: { regex: '^\\d{2}/\\d{2}/\\d{4}$', columnRange: [0.0, 0.20] },
                  columns: { date: [0.0, 0.20], description: [0.20, 0.80], amount: [0.80, 1.00] },
                  metadata: {
                    accountNumber: [{ regex: 'Cuenta:\\s*([0-9-]+)', captureGroup: 1 }],
                    initialBalance: [{ regex: 'Saldo Inicial:\\s*\\$?([0-9.,-]+)', captureGroup: 1 }],
                    finalBalance: [{ regex: 'Saldo Final:\\s*\\$?([0-9.,-]+)', captureGroup: 1 }]
                  }
                }
              }
    }));

    customGetDocumentMock = vi.fn().mockReturnValue({
      promise: Promise.resolve({
        numPages: 1,
        getPage: async () => ({
          getTextContent: async () => ({
            items: createPdfItems('Banco Galicia Existente', '1.000,00|1.400,00', [
              { date: '10/05/2026', desc: 'Deposito Mock Galicia', amount: '400,00' }
            ])
          })
        })
      })
    });

    // 3. Ejecutar parsePDF con un buffer que no hace match con el cache en memoria directamente,
    // forzando la detección y el onboarding.
    await parsePDF(Buffer.from('force_onboarding_statement_jaccard'));

    // 4. Verificar que se reutilizó el bankId existente
    const allProfiles = await db.bankProfile.findMany();
    expect(allProfiles.length).toBe(1);
    expect(allProfiles[0].bankId).toBe('galicia-business-existente');
  });

  it('debe respetar el cooldown de 24 horas y no gatillar Self-Healing si el perfil ya falló recientemente y tiene requiresReview: true', async () => {
    // 1. Crear un perfil que requiere revisión (requiresReview: true)
    await db.bankProfile.create({
      data: {
        bankId: 'galicia-cooldown',
        bankName: 'Banco Galicia Cooldown',
        fingerprints: JSON.stringify(['Galicia Cooldown', 'Galicia Cooldown Business']),
        requiresReview: true,
        isActive: true,
        config: JSON.stringify({
          layoutType: 'SINGLE_AMOUNT_COLUMN',
          lineGroupingTolerancePx: 5,
          numberFormat: {
            decimalSeparator: ',',
            thousandsSeparator: '.',
            negativeIndicator: '-',
            negativePosition: 'PREFIX'
          },
          rules: {
            anchor: {
              regex: '^\\d{2}/\\d{2}/\\d{4}$',
              columnRange: [0.0, 0.20]
            },
            columns: {
              date: [0.0, 0.20],
              description: [0.20, 0.80],
              amount: [0.80, 1.00]
            },
            metadata: {
              accountNumber: [{ regex: 'Cuenta:\\s*([0-9-]+)', captureGroup: 1 }],
              initialBalance: [{ regex: 'Saldo Inicial:\\s*\\$?([0-9.,-]+)', captureGroup: 1 }],
              finalBalance: [{ regex: 'Saldo Final:\\s*\\$?([0-9.,-]+)', captureGroup: 1 }]
            }
          }
        })
      }
    });

    // 2. Mockear el PDF con transacciones incorrectas para gatillar un fallo matemático
    customGetDocumentMock = vi.fn().mockReturnValue({
      promise: Promise.resolve({
        numPages: 1,
        getPage: async () => ({
          getTextContent: async () => ({
            items: createPdfItems('Banco Galicia Cooldown', '1.000,00|2.000,00', [
              { date: '10/05/2026', desc: 'Deposito Mock Galicia', amount: '400,00' }
            ])
          })
        })
      })
    });

    // 3. Ejecutar parsePDF. El self-healing está deshabilitado.
    const result = await parsePDF(Buffer.from('mock_galicia_cooldown_statement'));

    // 4. Verificar que no se llamó al LLM y que el perfil pendiente retiene
    //    todo movimiento detrás de la aprobación (nada se importa).
    expect(mockRequestProfile).not.toHaveBeenCalled();
    expect(result.requiresProfileApproval).toBe(true);
    expect(result.transactions).toEqual([]);
    expect(result.profilePreview?.transactionCount).toBe(1);
    expect(result.profilePreview?.mathValid).toBe(false);
    expect(result.warnings).toContain(
      'El formato del extracto requiere aprobación antes de importar movimientos.',
    );
    // The math-mismatch warning belongs to an importable run; with no imported
    // movement there is nothing to flag as imported-with-mismatch.
    expect(result.warnings.some(w => w.includes('La reconciliación matemática falló'))).toBe(false);
  });

  it('debe manejar de manera segura PDFs donde no se pueden extraer los saldos iniciales/finales, omitir reconciliación y registrar advertencias', async () => {
    // 1. Crear un perfil válido en la base de datos
    await db.bankProfile.create({
      data: {
        bankId: 'galicia-sin-saldos',
        bankName: 'Banco Galicia Sin Saldos',
        fingerprints: JSON.stringify(['Galicia Missing', 'Galicia Missing Business']),
        requiresReview: false,
        isActive: true,
        config: JSON.stringify({
          layoutType: 'SINGLE_AMOUNT_COLUMN',
          lineGroupingTolerancePx: 5,
          numberFormat: {
            decimalSeparator: ',',
            thousandsSeparator: '.',
            negativeIndicator: '-',
            negativePosition: 'PREFIX'
          },
          rules: {
            anchor: {
              regex: '^\\d{2}/\\d{2}/\\d{4}$',
              columnRange: [0.0, 0.20]
            },
            columns: {
              date: [0.0, 0.20],
              description: [0.20, 0.80],
              amount: [0.80, 1.00]
            },
            metadata: {
              accountNumber: [{ regex: 'Cuenta:\\s*([0-9-]+)', captureGroup: 1 }],
              initialBalance: [{ regex: 'Saldo Inicial Inexistente:\\s*\\$?([0-9.,-]+)', captureGroup: 1 }],
              finalBalance: [{ regex: 'Saldo Final Inexistente:\\s*\\$?([0-9.,-]+)', captureGroup: 1 }]
            }
          }
        })
      }
    });

    // 2. Mockear el PDF sin saldos iniciales ni finales
    customGetDocumentMock = vi.fn().mockReturnValue({
      promise: Promise.resolve({
        numPages: 1,
        getPage: async () => ({
          getTextContent: async () => ({
            items: createPdfItems('Banco Galicia Missing Balances', '', [
              { date: '10/05/2026', desc: 'Deposito Mock Galicia', amount: '400,00' }
            ])
          })
        })
      })
    });

    // 3. Ejecutar parsePDF
    const result = await parsePDF(Buffer.from('mock_galicia_sin_saldos_statement'));

    // 4. Verificar que no explota, marca mathValid como false, y agrega los warnings correspondientes
    expect(result.mathValid).toBe(false);
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(result.warnings.some(w => w.includes('No se pudo extraer el saldo'))).toBe(true);
  });
});
