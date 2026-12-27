Write only the integer function clip with Interval pointer t and four
doubles o, d, lo and hi. For a parallel ray, when d equals zero, return
whether o is between lo and hi inclusive. Otherwise calculate doubles
a and b by subtracting o from lo and hi respectively and dividing each
difference by d. Set t's near to the maximum of its previous near and
the smaller of a and b. Set t's far to the minimum of its previous far
and the larger of a and b. Return whether near is less than or equal to far.
