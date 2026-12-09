// A revision minted by bd4f35c72a, before packing rejected empty Material types.
export const invalidMaterialBase = {
  terminal: {
    identity: "patch-legacy",
    digest: "sha256:a85326ef5425456dc923bf14fd5363ee3542b5227f63d34ad7bef0f4cbab5fa1",
  },
  manifests: [
    [
      "sha256:a85326ef5425456dc923bf14fd5363ee3542b5227f63d34ad7bef0f4cbab5fa1",
      {
        version: 1,
        materialProjection: "sha256:3faa7261a398e7e5a651c5cc58f229ece3135644587f3a218b99d0c8d7e7c594",
        bases: [],
        metadata: { citations: [], properties: {} },
        operationCount: 1,
        structure: [],
        structureChunks: [],
        nodeMetadataChunks: [],
        edgeMetadataChunks: [],
        tagMetadataChunks: [],
        nodeMaterialChunks: [],
        sharedMetadataIndex: { nodes: [], edges: [], tags: [], unattached: [] },
        sharedMaterialIndex: {
          nodes: [],
          unattached: ["sha256:8fcefc46a55af9472c7d898ae0cb38e123038ac8ae5de819dc25f280c0b0fcdc"],
          removals: [],
        },
        materialIndex: [[4, "sha256:9cea41304b738d9b7ad8f98380fa0dd7d529cfa663fac023e5df664e847f0ca9"]],
        metadataSetIndex: [],
      },
    ],
  ],
  chunks: [
    [
      "sha256:8fcefc46a55af9472c7d898ae0cb38e123038ac8ae5de819dc25f280c0b0fcdc",
      {
        kind: "operations",
        operations: [
          {
            index: 0,
            operation: {
              kind: "add-material",
              material: {
                id: "m",
                playground: "notes",
                type: "",
                about: [],
                content: {
                  kind: "blob",
                  hash: "sha256:1d576f473e30e1b5828ea271d2a25598d6c7db12c47112c1ade052e2a6293fac",
                  mediaType: "text/plain",
                },
                meta: {},
              },
            },
          },
        ],
      },
    ],
    [
      "sha256:3320a46330bb14dfe0d9b8a13a82dffd453c1646ef79dcd85cb80eebf03f424f",
      {
        kind: "material-headers",
        entries: [
          {
            index: 0,
            kind: "add-material",
            id: "m",
            playground: "notes",
            about: [],
            bodyDigest: "sha256:e1e2f519b5a0371358562fe6911c55eef3d2644c78ed3628d64246b17f0e75d1",
          },
        ],
      },
    ],
    [
      "sha256:3faa7261a398e7e5a651c5cc58f229ece3135644587f3a218b99d0c8d7e7c594",
      { kind: "digest-leaf", digests: ["sha256:3320a46330bb14dfe0d9b8a13a82dffd453c1646ef79dcd85cb80eebf03f424f"] },
    ],
    [
      "sha256:9cea41304b738d9b7ad8f98380fa0dd7d529cfa663fac023e5df664e847f0ca9",
      {
        kind: "directory-leaf",
        entries: [
          [
            "4f73d5ce5d18acf53eb4d1a8f2b9947ff766a327f7cf2c6ba3d21ad7ccf696db",
            ["sha256:8fcefc46a55af9472c7d898ae0cb38e123038ac8ae5de819dc25f280c0b0fcdc"],
          ],
        ],
      },
    ],
  ],
} as const;
