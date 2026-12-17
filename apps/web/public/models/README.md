# Modelo facial (cadastro pelo site)

`mobilefacenet.tflite` é uma cópia byte a byte do modelo do app terminal
(`moravoz-facial-app/app/src/main/assets/mobilefacenet.tflite`, md5
`7945c78f4484c99560df461df85baa2f` em 2026-12-17).

O cadastro pelo site (`/painel/facial`) gera o template **no navegador**
com este mesmo modelo — entrada 112×112 RGB normalizada `(p-128)/128`,
saída vetor L2-normalizado, `modelVersion: 'mobilefacenet-v1'` — para o
template ser comparável com o reconhecimento do terminal. Se o modelo
do terminal mudar, esta cópia tem de mudar junto (e a `modelVersion`
também), senão os templates cadastrados pelo site deixam de casar.

Nenhuma foto sai do navegador: só o template (vetor de números) é
enviado ao backend em `POST /facial/enrollments`.
