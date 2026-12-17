import type { Metadata } from 'next';
import Link from 'next/link';
import SupportLink from '@/components/support-link';

export const metadata: Metadata = {
  title: 'Excluir sua conta — MoraVoz',
  description:
    'Como excluir sua conta do MoraVoz e os dados dela, pelo aplicativo ou pela web.',
};

/**
 * Página pública de exclusão de conta (exigida pela Google Play:
 * link público, sem login, explicando como excluir a conta e os
 * dados). O caminho no aplicativo é a aba Mais → Excluir conta,
 * com confirmação por senha (AccountSection).
 */
export default function ExcluirContaPage() {
  return (
    <div className="container">
      <article className="legal">
        <h1>Excluir sua conta do MoraVoz</h1>
        <p>
          Se você usa o MoraVoz e quer excluir sua conta e os dados
          dela, tem dois caminhos:
        </p>

        <h2>Pelo aplicativo (na hora)</h2>
        <p>
          Abra o MoraVoz, entre na sua conta, vá na aba{' '}
          <strong>Mais</strong> e toque em{' '}
          <strong>Excluir conta</strong>, confirmando com a sua senha.
          A exclusão remove seus dados de acesso, encerra todas as
          sessões e revoga o acesso do aparelho.
        </p>

        <h2>Pela web (sem o app)</h2>
        <p>
          Envie um e-mail para{' '}
          <a href="mailto:suporte@moravoz.com.br?subject=Excluir%20minha%20conta">
            suporte@moravoz.com.br
          </a>{' '}
          (ou{' '}
          <a href="mailto:p.marciorive10@gmail.com?subject=Excluir%20minha%20conta">
            p.marciorive10@gmail.com
          </a>
          ) com o assunto <strong>&quot;Excluir minha conta&quot;</strong>,
          usando o mesmo e-mail da sua conta MoraVoz. Respondemos
          confirmando o recebimento e concluímos a exclusão.
        </p>

        <h2>O que é apagado</h2>
        <p>
          Os dados da sua conta: nome, e-mail, telefone, vínculos com
          imóveis e unidades, sessões e o identificador de
          notificação do aparelho. Os links e senhas de acesso
          criados por você são revogados.
        </p>

        <h2>O que pode ficar guardado</h2>
        <p>
          Registros históricos de acesso (chamadas, entradas e
          aberturas do portão) são mantidos de forma anonimizada por
          até 2 anos, conforme nossa{' '}
          <Link href="/privacidade">Política de Privacidade</Link>,
          apenas para segurança e auditoria do imóvel. Nada fica
          ligado ao seu nome ou e-mail depois da exclusão.
        </p>
        <p>
          Se você for o único administrador de um imóvel, será
          preciso convidar outro administrador antes de excluir a
          conta.
        </p>

        <p className="legal-links">
          <Link href="/privacidade">Política de Privacidade</Link>
          <Link href="/termos">Termos de Uso</Link>
          <SupportLink />
        </p>
      </article>
    </div>
  );
}
