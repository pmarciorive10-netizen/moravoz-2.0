// Ícones do app desenhados só com Views (sem biblioteca de ícones
// nem emoji): o projeto não tem dependência nativa de ícones e
// adicionar uma exigiria ligação nativa — estes ícones geométricos
// simples funcionam em Android e iOS sem mais nada. Só apresentação:
// nenhum ícone muda comportamento.
import { View, type ViewStyle } from 'react-native';

export type IconName = 'home' | 'history' | 'bell' | 'more' | 'gate' | 'user';

interface IconProps {
  readonly name: IconName;
  readonly size?: number;
  readonly color?: string;
}

const CENTER: ViewStyle = { justifyContent: 'center', alignItems: 'center' };

/**
 * Ícone geométrico de `size` px na cor dada. Os desenhos usam
 * truques de borda (triângulo do telhado) e círculos/retângulos
 * com raio — todos suportados pelo React Native.
 */
export function Icon({ name, size = 22, color = '#FFFFFF' }: IconProps) {
  const s = size;
  if (name === 'home') {
    return (
      <View style={[{ width: s, height: s }, CENTER]}>
        <View
          style={{
            width: 0,
            height: 0,
            borderLeftWidth: s * 0.5,
            borderRightWidth: s * 0.5,
            borderBottomWidth: s * 0.42,
            borderLeftColor: 'transparent',
            borderRightColor: 'transparent',
            borderBottomColor: color,
          }}
        />
        <View
          style={{
            width: s * 0.72,
            height: s * 0.45,
            backgroundColor: color,
            marginTop: s * 0.02,
            justifyContent: 'flex-end',
            alignItems: 'center',
          }}
        >
          <View
            style={{
              width: s * 0.2,
              height: s * 0.3,
              backgroundColor: '#020B1A',
            }}
          />
        </View>
      </View>
    );
  }
  if (name === 'history') {
    return (
      <View style={[{ width: s, height: s }, CENTER]}>
        <View
          style={{
            width: s * 0.92,
            height: s * 0.92,
            borderRadius: s * 0.46,
            borderWidth: 2,
            borderColor: color,
            justifyContent: 'center',
            alignItems: 'center',
          }}
        >
          <View
            style={{
              position: 'absolute',
              width: 2,
              height: s * 0.26,
              backgroundColor: color,
              top: s * 0.2,
            }}
          />
          <View
            style={{
              position: 'absolute',
              width: s * 0.22,
              height: 2,
              backgroundColor: color,
              left: s * 0.46,
              top: s * 0.46 - 1,
            }}
          />
        </View>
      </View>
    );
  }
  if (name === 'bell') {
    return (
      <View style={[{ width: s, height: s }, CENTER]}>
        <View
          style={{
            width: s * 0.14,
            height: s * 0.14,
            borderRadius: s * 0.07,
            backgroundColor: color,
            marginBottom: 1,
          }}
        />
        <View
          style={{
            width: s * 0.72,
            height: s * 0.52,
            backgroundColor: color,
            borderTopLeftRadius: s * 0.36,
            borderTopRightRadius: s * 0.36,
            borderBottomLeftRadius: 2,
            borderBottomRightRadius: 2,
          }}
        />
        <View
          style={{
            width: s * 0.16,
            height: s * 0.16,
            borderRadius: s * 0.08,
            backgroundColor: color,
            marginTop: 1,
          }}
        />
      </View>
    );
  }
  if (name === 'more') {
    return (
      <View
        style={[
          { width: s, height: s, flexDirection: 'row', gap: s * 0.14 },
          CENTER,
        ]}
      >
        {[0, 1, 2].map((dot) => (
          <View
            key={dot}
            style={{
              width: s * 0.2,
              height: s * 0.2,
              borderRadius: s * 0.1,
              backgroundColor: color,
            }}
          />
        ))}
      </View>
    );
  }
  if (name === 'gate') {
    return (
      <View style={[{ width: s, height: s }, CENTER]}>
        <View
          style={{
            width: s * 0.94,
            height: s * 0.82,
            borderWidth: 2,
            borderColor: color,
            borderRadius: 3,
            flexDirection: 'row',
            justifyContent: 'space-evenly',
            alignItems: 'stretch',
            paddingVertical: s * 0.06,
          }}
        >
          {[0, 1, 2].map((bar) => (
            <View key={bar} style={{ width: 2, backgroundColor: color }} />
          ))}
        </View>
      </View>
    );
  }
  // 'user': cabeça redonda + ombros.
  return (
    <View style={[{ width: s, height: s }, CENTER]}>
      <View
        style={{
          width: s * 0.4,
          height: s * 0.4,
          borderRadius: s * 0.2,
          backgroundColor: color,
        }}
      />
      <View
        style={{
          width: s * 0.78,
          height: s * 0.38,
          backgroundColor: color,
          borderTopLeftRadius: s * 0.39,
          borderTopRightRadius: s * 0.39,
          marginTop: s * 0.06,
        }}
      />
    </View>
  );
}
