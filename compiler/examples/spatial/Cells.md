The cells are four units wide and eight units tall. The column function shifts
its signed input right by two bits. The row function shifts its signed input
right by three bits. Use arithmetic shifts, rounding down even for negatives.
For example, column of 11 is 2 and column of -1 is -1. Row of 19 is 2
and row of -9 is -2. Both helpers ignore their second argument.
