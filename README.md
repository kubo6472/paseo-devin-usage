# Devin usage for Paseo

A server-only Paseo plugin that shows the signed-in Devin CLI account's plan quota and overage in Paseo **Usage**.

After publication, install it with:

```sh
paseo plugin add git:kubo6472/paseo-devin-usage
```

The daemon host must have the Devin CLI installed and signed in. See `OVERVIEW.md` for the credential, network, and privacy behavior.

## Development

```sh
npm install
npm test
npm run typecheck
paseo plugin install /absolute/path/to/paseo-devin-usage
```

Paseo compiles the TypeScript entry directly. There is no build step.
