import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  transpilePackages: ['@moravoz/brand', '@moravoz/shared-types'],
  webpack: (config) => {
    // Cadastro facial: o @tensorflow/tfjs-tflite importa
    // `../tflite_web_api_client` (e `./tflite_web_api_client`) a partir
    // de dist/, mas o arquivo vive em wasm/ no pacote — sem este alias
    // o webpack não resolve e o build falha. Os binários .wasm em si
    // são carregados em runtime do CDN (setWasmPath em
    // src/lib/facial-embedding.ts).
    const tfliteWebApiClient = require.resolve(
      '@tensorflow/tfjs-tflite/wasm/tflite_web_api_client.js',
    );
    config.resolve = config.resolve ?? {};
    config.resolve.alias = {
      ...(config.resolve.alias as Record<string, string> | undefined),
      '../tflite_web_api_client$': tfliteWebApiClient,
      './tflite_web_api_client$': tfliteWebApiClient,
    };
    return config;
  },
};

export default nextConfig;
