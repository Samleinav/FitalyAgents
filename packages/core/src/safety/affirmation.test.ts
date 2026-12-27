import { describe, expect, it } from 'vitest'
import { readYesNo } from './affirmation.js'

describe('readYesNo()', () => {
  it.each([
    'sí',
    'si',
    'Sí, dale',
    'sí, aprobado',
    'ok',
    'Dale, gracias',
    'Sí, por favor',
    'está bien',
    'de acuerdo',
    'sí, apruebo el reembolso',
    'claro que sí',
    'perfecto',
    'yes, go ahead please',
    'approved',
    'go ahead',
  ])('reads "%s" as yes', (text) => {
    expect(readYesNo(text)).toBe('yes')
  })

  it.each([
    'no',
    'No, gracias',
    'mejor no',
    'claro que no',
    'no autorizo',
    'no apruebo el reembolso',
    'no, rechaza eso',
    'cancela la orden',
    'nada',
    'no estoy de acuerdo',
    'no, thanks',
  ])('reads "%s" as no', (text) => {
    expect(readYesNo(text)).toBe('no')
  })

  it.each([
    'No es posible',
    'no, siento que es mucho',
    'hmm no sé',
    'sí, pero mañana',
    'sí no',
    'ok, no',
    'si me hace descuento',
    'si el gerente quiere',
    'sí, pero no hoy',
    'dale 5000',
    '¿sí?',
    'Conozco al cliente, dale',
  ])('reads "%s" as unclear', (text) => {
    expect(readYesNo(text)).toBe('unclear')
  })

  it.each(['necesito pensarlo', 'es que necesito mi dinero', 'Conozco al cliente', '', '   '])(
    'finds no answer in "%s"',
    (text) => {
      expect(readYesNo(text)).toBe('none')
    },
  )
})
