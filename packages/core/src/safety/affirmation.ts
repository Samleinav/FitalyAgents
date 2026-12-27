/**
 * - `yes` / `no`: a plain answer.
 * - `unclear`: there is a yes or a no in it, but also something else. Ask again.
 * - `none`: no answer at all.
 */
export type YesNo = 'yes' | 'no' | 'unclear' | 'none'

const words = (list: string) => new Set(list.split(' '))

/** Always a yes. Next to a "no" the sentence contradicts itself. */
const YES = words('si yes yeah yep ok okey okay dale vale')

/** A yes on their own, a no when negated: "apruebo" / "no apruebo". */
const AGREE = words(
  'claro correcto correcta perfecto listo bien acuerdo adelante procede proceda hazlo hagalo ' +
    'confirmo confirma confirmar confirmado confirmada confirm confirmed ' +
    'apruebo aprobado aprobada approve approved autorizo autorizado autorizada ' +
    'acepto aceptado aceptada accept accepted sure ahead',
)

const NO = words(
  'no nop nope nah nunca jamas tampoco nada ' +
    'rechazo rechaza rechazar rechazado rechazada deniego denegar denegado denegada ' +
    'cancela cancelar cancelo cancelado cancelada cancel olvidalo dejalo deny denied reject rejected',
)

/** Words that do not change the answer. Any word outside these lists makes it unclear. */
const NEUTRAL = words(
  'por favor porfa gracias muchas muy pues entonces bueno que de del al el la los las lo un una y ' +
    'es esta este esto ese esa eso estoy todo senor senora ' +
    'reembolso devolucion pago cobro reserva reservacion orden pedido compra descuento solicitud ' +
    'please thanks thank you go the it that this refund payment booking order',
)

/** Words that soften a no ("mejor no"), but leave a yes in doubt. */
const NEUTRAL_IN_NO = words('mejor quiero')

/** What may follow an unaccented "si" for it to be a yes and not an "if". */
const AFTER_SI = words('por porfa gracias senor senora claro please')

/**
 * Read a spoken or written answer to a yes/no question.
 *
 * It matches whole words and is strict on purpose: a wrong "yes" moves money, while an
 * unclear answer only costs one more question. Covers Spanish and English.
 *
 * @param actionWords Words that repeat what was asked, such as "cancélela" when asking to
 *   cancel. They neither accept nor refuse, so "sí, cancélela" is a yes.
 */
export function readYesNo(text: string, actionWords: string[] = []): YesNo {
  const lower = text.toLowerCase()
  const repeated = new Set(actionWords.map((word) => withoutAccents(word.toLowerCase())))
  const tokens = withoutAccents(lower.replace(/\bsí/g, 'si_'))
    .split(/[\s.,;:!¡¿?"'()]+/)
    .filter((token) => token && !repeated.has(token))
  const plain = tokens.map((token) => (token === 'si_' ? 'si' : token))

  const has = (set: Set<string>) => plain.some((token) => set.has(token))
  const saysYes = has(YES)
  const saysNo = has(NO)
  const agrees = has(AGREE)
  if (!saysYes && !saysNo && !agrees) return 'none'

  if (/[?¿]/.test(lower) || (saysYes && saysNo)) return 'unclear'

  const known = (token: string) =>
    YES.has(token) ||
    AGREE.has(token) ||
    NO.has(token) ||
    NEUTRAL.has(token) ||
    (saysNo && NEUTRAL_IN_NO.has(token))
  if (!plain.every(known)) return 'unclear'

  if (saysNo) return 'no'

  // "si el pago..." is an "if", not a yes
  const isConditional = tokens.some((token, i) => {
    const next = tokens[i + 1]
    return (
      token === 'si' &&
      next !== undefined &&
      !YES.has(next) &&
      !AGREE.has(next) &&
      !AFTER_SI.has(next)
    )
  })
  return isConditional ? 'unclear' : 'yes'
}

function withoutAccents(text: string): string {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
}
