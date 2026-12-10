// Botão de ação principal com o gradiente azul elétrico -> ciano
// do redesign (ImageBackground com o PNG de gradiente embutido — o
// React Native não tem gradiente nativo sem dependência nova). Só
// apresentação: o `onPress` e o `disabled` são os mesmos de um
// Pressable normal.
import {
  ImageBackground,
  Pressable,
  Text,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { MORAVOZ_GRADIENT_PRIMARY_URI } from '../assets/brand-images';
import { styles } from './styles';

interface GradientButtonProps {
  readonly label: string;
  readonly onPress: () => void;
  readonly disabled?: boolean;
  readonly accessibilityLabel?: string;
  readonly style?: StyleProp<ViewStyle>;
}

export function GradientButton({
  label,
  onPress,
  disabled = false,
  accessibilityLabel,
  style,
}: GradientButtonProps) {
  return (
    <ImageBackground
      source={{ uri: MORAVOZ_GRADIENT_PRIMARY_URI }}
      style={[styles.gradientButton, style]}
      imageStyle={styles.gradientButtonImage}
      resizeMode="stretch"
    >
      <Pressable
        style={[
          styles.gradientButtonPressable,
          disabled ? styles.gradientButtonDisabled : null,
        ]}
        onPress={onPress}
        disabled={disabled}
        accessibilityLabel={accessibilityLabel ?? label}
      >
        <Text style={styles.gradientButtonText}>{label}</Text>
      </Pressable>
    </ImageBackground>
  );
}
