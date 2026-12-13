'use client';

import { useState } from 'react';

/**
 * Campo de senha com botão Mostrar/Ocultar (polimento item 2).
 *
 * Componente partilhado por login, recuperar-senha, primeiro-acesso
 * e painel/conta — o padrão nasceu na página da conta e foi
 * extraído para aqui sem mudar o aspeto (`.password-field` /
 * `.password-toggle` em globals.css).
 *
 * Acessibilidade: o botão é `type="button"` (nunca submete o
 * formulário), anuncia o que faz em pt-BR com o nome do campo
 * («Mostrar senha», «Ocultar nova senha»…) e expõe o estado com
 * `aria-pressed`. Cada campo tem o seu estado: mostrar a senha
 * nova não mostra a confirmação.
 */
export default function PasswordField({
  id,
  label,
  value,
  onChange,
  autoComplete,
  disabled = false,
  minLength,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  autoComplete: string;
  disabled?: boolean;
  minLength?: number;
}) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div className="password-field">
        <input
          id={id}
          type={visible ? 'text' : 'password'}
          autoComplete={autoComplete}
          required
          minLength={minLength}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          disabled={disabled}
        />
        <button
          type="button"
          className="btn btn-secondary password-toggle"
          onClick={() => setVisible((current) => !current)}
          disabled={disabled}
          aria-label={
            visible
              ? `Ocultar ${label.toLowerCase()}`
              : `Mostrar ${label.toLowerCase()}`
          }
          aria-pressed={visible}
        >
          {visible ? 'Ocultar' : 'Mostrar'}
        </button>
      </div>
    </div>
  );
}
