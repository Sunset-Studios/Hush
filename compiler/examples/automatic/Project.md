## Optimize

automatic

## Host double run()

The global double array input and integer length are provided. Initialize a double total to 0.0. Loop for int i from 0 while i < length. Add charge(i + 1, input[i]) to total on each iteration. Return total. Call the existing double charge(int n, double rate) without defining it.

## Host double charge(int n, double rate)

Calculate a tiered tariff. Initialize a double total to 0.0. Use a for loop with integer k from 1 to n inclusive and add k times rate on each iteration. Return total.

## Examples

[] gives [0]
[0.5] gives [0.5]
[1,2,3] gives [25]
