# ESP32 Gate — projeto PlatformIO

Firmware do módulo de portão (ESP32 DevKit + relé). Documentação completa
em [`../README.md`](../README.md) e contrato MQTT em
[`../PROTOCOL.md`](../PROTOCOL.md).

```bash
cp src/config.example.h src/config.h   # editar com os dados reais
pio run                                 # compilar
pio run -t upload                       # gravar por USB
pio device monitor                      # logs (115200 baud)
```

`src/config.h` tem credenciais e **não é versionado**.
