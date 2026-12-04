import Link from 'next/link';
import { MORAVOZ_BRAND } from '@moravoz/brand';

export default function HomePage() {
  return (
    <>
      <section
        className="hero"
        style={{ background: MORAVOZ_BRAND.gradients.primaryCss }}
      >
        <div className="container">
          <h1>MoraVoz 2.0</h1>
          <p className="slogan">{MORAVOZ_BRAND.slogan}</p>
          <p>
            A plataforma para condomínios que liga a portaria ao morador: o
            visitante chega, escaneia o QR e fala com o morador por voz e
            vídeo. O morador autoriza a abertura do portão direto pelo app.
          </p>
          <Link className="btn btn-primary" href="/login">
            Entrar no painel
          </Link>
        </div>
      </section>

      <section className="section">
        <div className="container">
          <h2>Como funciona</h2>
          <ol className="steps">
            <li className="step">
              <span className="step-number">1</span>
              <h3>Visitante escaneia o QR</h3>
              <p>
                Na portaria, o visitante aponta a câmera do celular para o
                código QR do condomínio e inicia a chamada.
              </p>
            </li>
            <li className="step">
              <span className="step-number">2</span>
              <h3>Chamada com o morador</h3>
              <p>
                O morador recebe uma chamada de voz e vídeo e vê quem está na
                portaria antes de decidir.
              </p>
            </li>
            <li className="step">
              <span className="step-number">3</span>
              <h3>Portão liberado pelo app</h3>
              <p>
                O morador autoriza a abertura do portão com um toque. Tudo
                fica registrado no histórico de acessos do condomínio.
              </p>
            </li>
          </ol>
        </div>
      </section>

      <section className="section">
        <div className="container">
          <h2>Para quem é o MoraVoz</h2>
          <p>
            Para moradores, que atendem a portaria de qualquer lugar; para
            síndicos, que acompanham os acessos do condomínio; e para
            porteiros e técnicos, que operam a portaria com um só painel.
          </p>
          <p>
            Cada condomínio vê somente os seus dados. Uma mesma conta pode
            pertencer a mais de um condomínio, com um papel diferente em cada
            um.
          </p>
          <Link className="btn btn-secondary" href="/login">
            Acessar minha conta
          </Link>
        </div>
      </section>
    </>
  );
}
